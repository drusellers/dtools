const HOSTS = new Set(['api.samanage.com', 'apieu.samanage.com', 'apiau.samanage.com']);
const TERMINAL_STATES = new Set(['resolved', 'closed', 'canceled', 'cancelled']);

function ticketUrl(ticket) {
  for (const value of [ticket.href_account_domain, ticket.href]) {
    if (typeof value !== 'string') continue;
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && !url.username && !url.password && !url.port) return url.href;
    } catch { /* Try the other documented link field. */ }
  }
  throw new Error('SolarWinds ticket is missing a valid HTTPS link.');
}

function dueDate(value) {
  if (value == null || value === '') return null;
  const day = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(value)?.[1];
  if (!day || !Number.isFinite(Date.parse(value)) || new Date(day).toISOString().slice(0, 10) !== day) {
    throw new Error('Invalid SolarWinds due date.');
  }
  return day;
}

export function solarwindsHost(host = 'api.samanage.com') {
  if (!HOSTS.has(host)) throw new Error('SOLARWINDS_HOST must be api.samanage.com, apieu.samanage.com, or apiau.samanage.com.');
  return host;
}

export function solarwindsAssignee(assignee) {
  if (typeof assignee !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(assignee.trim()) || assignee.trim().length > 254) {
    throw new Error('Provide your SolarWinds Service Desk account email with --assignee or SOLARWINDS_ASSIGNEE.');
  }
  return assignee.trim().toLowerCase();
}

// Contract: https://apidoc.samanage.com/ (Service URL, Pagination, and List all Incidents).
export class SolarWindsClient {
  constructor({ token, assignee, host, fetchImpl = fetch }) {
    this.base = `https://${solarwindsHost(host)}`;
    if (typeof token !== 'string' || !/^[\x21-\x7e]{1,16384}$/.test(token)) throw new Error('Set SOLARWINDS_TOKEN to your SolarWinds Service Desk API token.');
    this.token = token;
    this.assignee = solarwindsAssignee(assignee);
    this.fetch = fetchImpl;
  }

  async getPage(page, limit) {
    const url = new URL('/incidents.json', this.base);
    url.search = new URLSearchParams({ page: String(page), per_page: String(limit), layout: 'short' }).toString();
    let response;
    try {
      response = await this.fetch(url, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { 'X-Samanage-Authorization': `Bearer ${this.token}`, Accept: 'application/vnd.samanage.v2.1+json' },
      });
    } catch {
      throw Object.assign(new Error('SolarWinds request failed or timed out.'), { usageCode: 'network' });
    }
    if (!response.ok) throw Object.assign(new Error(`SolarWinds returned HTTP ${response.status}. Check token, region, and access.`), { usageCode: `http_${response.status}` });
    let tickets;
    try { tickets = await response.json(); } catch { throw new Error('Invalid SolarWinds response.'); }
    if (!Array.isArray(tickets)) throw new Error('Invalid SolarWinds response.');

    const total = response.headers.get('X-Total-Pages');
    if (total !== null && (!/^\d+$/.test(total) || !Number.isSafeInteger(Number(total)))) throw new Error('Invalid SolarWinds page count.');
    // Use Link only as a continuation signal; never send credentials to a returned URL.
    const next = /;\s*rel\s*=\s*(?:"next"|next(?=\s*(?:;|,|$)))/i.test(response.headers.get('Link') || '');
    return { tickets, more: Number(total) > page || next };
  }

  async list({ limit = 100, maxPages = 10 } = {}) {
    const tasks = new Map();
    let pages = 0;
    let more;
    do {
      const page = await this.getPage(pages + 1, limit);
      pages++;
      for (const ticket of page.tickets) {
        if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) throw new Error('Invalid SolarWinds ticket.');
        const assignee = ticket.assignee;
        if (![true, 'true'].includes(assignee?.is_user) || typeof assignee.email !== 'string' || assignee.email.toLowerCase() !== this.assignee) continue;
        if (typeof ticket.state !== 'string' || !ticket.state.trim()) throw new Error('Invalid SolarWinds ticket state.');
        if (TERMINAL_STATES.has(ticket.state.trim().toLowerCase())) continue;
        if (!(typeof ticket.id === 'string' && /^\d+$/.test(ticket.id)) && !(Number.isSafeInteger(ticket.id) && ticket.id > 0)) throw new Error('Invalid SolarWinds ticket ID.');
        if (typeof ticket.name !== 'string') throw new Error('Invalid SolarWinds ticket title.');
        const id = String(ticket.id);
        tasks.set(id, {
          source: 'solarwinds', id, title: ticket.name, status: 'open', sourceStatus: ticket.state,
          dueDate: dueDate(ticket.due_at), project: null, projectIds: [], url: ticketUrl(ticket),
        });
      }
      more = page.more;
    } while (more && pages < maxPages);
    return { tasks: [...tasks.values()], coverage: { pages, complete: !more, reason: more ? 'max_pages' : 'exhausted' } };
  }
}
