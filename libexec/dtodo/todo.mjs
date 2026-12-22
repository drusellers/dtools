import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WrikeClient } from './wrike.mjs';
import { SolarWindsClient, solarwindsAssignee, solarwindsHost } from './solarwinds.mjs';
import { thingsTasks } from './things.mjs';
import { appendUsage, usageEvent, usageSummary } from './usage.mjs';
import { saveCredentials, resolveCredentials, resolveSolarWindsCredentials, promptToken, logout } from './auth.mjs';

const HELP = `Usage:
  dtodo login [--source wrike] [--host www.wrike.com]
  dtodo login --source solarwinds [--assignee EMAIL] [--host api.samanage.com]
  dtodo logout [--source wrike|solarwinds]
  dtodo list [--source things|wrike|solarwinds] [--limit 100] [--max-pages 10]
  dtodo today [--source things|wrike|solarwinds] [--limit 100] [--max-pages 10]
  dtodo overdue [--source things|wrike|solarwinds] [--limit 100] [--max-pages 10]
  dtodo usage [--since YYYY-MM-DD] [--before YYYY-MM-DD]

Read-only, JSON on stdout; diagnostics on stderr. No syncing or task writes.
Default sources: Things and Wrike (both must succeed). Only open/deferred work is included.
SolarWinds Service Desk is opt-in: --source solarwinds. For login, set --assignee
or SOLARWINDS_ASSIGNEE to your account email. Supply the JWT at the hidden prompt
or with SOLARWINDS_TOKEN. Set --host or SOLARWINDS_HOST for your region:
api.samanage.com (default), apieu.samanage.com, or apiau.samanage.com.
For reads, SOLARWINDS_TOKEN plus SOLARWINDS_ASSIGNEE override saved credentials.
Wrike: only assignments to the token owner; every task includes its permalink.
Login prompts for a hidden personal token, verifies it, and saves it privately.
WRIKE_TOKEN overrides saved credentials. Optional WRIKE_HOST (or login --host):
www.wrike.com, app-eu.wrike.com, app-us2.wrike.com. Logout removes only the saved token.
Things: macOS, Things running, Automation permission. Uses supported scripting, not SQLite.
Today: Things' Today list; Wrike and SolarWinds work due today. Overdue: due before today.
Calendar dates use the machine's local day; API deadlines retain their source date.
--limit is the API page size (1-1000); --max-pages bounds paging (1-100).
Check coverage.complete: date-filtered results may be incomplete when paging is capped.
DTODO_HOME overrides the private credentials/usage directory (default: ~/.config/dtools/dtodo,
respecting XDG_CONFIG_HOME). Logs rotate daily in UTC and retain 90 days.
Only command shapes/counts/timing are logged; DTODO_USAGE_LOG=0 disables logging.
Requires Node.js 20+. Source-specific credential files are mode 600 (directory 700).
Tokens are unencrypted at rest; use disk encryption/private ACLs. No secrets are logged.
Task content is never cached. Login is token-based, not browser OAuth.
DTODO_DEBUG=1 prints the Wrike host and masked token suffix (last 5) to stderr only.
`;

export function parseArgs(args) {
  if (!args.length || args[0] === '--help' || args[0] === '-h') return { command: 'help' };
  const command = args[0];
  const allowed = command === 'login' ? ['source', 'host', 'assignee'] : command === 'logout' ? ['source'] : command === 'usage' ? ['since', 'before'] : ['list', 'today', 'overdue'].includes(command) ? ['source', 'limit', 'max-pages'] : null;
  if (!allowed) throw new Error('Unknown command. Use dtodo --help.');
  const options = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--help' || args[i] === '-h') return { command: 'help' };
    const key = args[i].startsWith('--') ? args[i].slice(2) : '';
    if (!allowed.includes(key) || Object.hasOwn(options, key)) throw new Error('Unexpected or repeated argument. Use dtodo --help.');
    const value = args[++i];
    if (!value || value.startsWith('-')) throw new Error(`Missing value for --${key}.`);
    options[key] = value;
  }
  if (command === 'login' || command === 'logout') {
    if (options.source && !['wrike', 'solarwinds'].includes(options.source)) throw new Error('Login/logout --source must be wrike or solarwinds.');
    if (options.source === 'solarwinds') {
      if (options.host) solarwindsHost(options.host);
      if (options.assignee) solarwindsAssignee(options.assignee);
    } else {
      if (options.assignee) throw new Error('--assignee applies only to SolarWinds login.');
      if (options.host && !['www.wrike.com', 'app-eu.wrike.com', 'app-us2.wrike.com'].includes(options.host)) throw new Error('--host must be www.wrike.com, app-eu.wrike.com, or app-us2.wrike.com.');
    }
  } else if (options.source && !['things', 'wrike', 'solarwinds'].includes(options.source)) throw new Error('--source must be things, wrike, or solarwinds.');
  for (const [key, max] of [['limit', 1000], ['max-pages', 100]]) {
    if (options[key] && (!/^\d+$/.test(options[key]) || +options[key] < 1 || +options[key] > max)) throw new Error(`--${key} must be an integer from 1 to ${max}.`);
  }
  if (options.source === 'things' && (options.limit || options['max-pages'])) throw new Error('Paging options apply only to Wrike and SolarWinds.');
  for (const key of ['since', 'before']) {
    const date = options[key];
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) throw new Error(`--${key} must be a valid YYYY-MM-DD date (UTC).`);
  }
  if (options.since && options.before && options.since >= options.before) throw new Error('--since must precede --before.');
  return { command, options };
}

export function localDay(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export async function readTasks(parsed, { things = thingsTasks, wrike, solarwinds, now = new Date() }) {
  const { command, options } = parsed;
  const sources = options.source ? [options.source] : ['things', 'wrike'];
  const day = localDay(now);
  const tasks = [];
  const coverage = { count: 0, pages: 0, complete: true, reason: 'exhausted', sources: {} };
  // Fail closed: never report one source as a successful combined result.
  for (const source of sources) {
    const result = source === 'things' ? await things({ command }) : await (source === 'wrike' ? wrike : solarwinds).list({
      limit: +(options.limit || 100), maxPages: +(options['max-pages'] || 10),
    });
    const selected = result.tasks.filter(task => command === 'list' || (command === 'today' && source === 'things') ||
      (command === 'today' ? task.dueDate === day : task.dueDate && task.dueDate < day));
    tasks.push(...selected);
    coverage.sources[source] = { ...result.coverage, count: selected.length };
    coverage.pages += result.coverage.pages;
    if (!result.coverage.complete) { coverage.complete = false; coverage.reason = 'max_pages'; }
  }
  coverage.count = tasks.length;
  return { tasks, coverage };
}

export async function main(args = process.argv.slice(2), { env = process.env, stdout = value => console.log(value), stderr = value => console.error(value), things = thingsTasks, fetchImpl = fetch, tokenPrompt = promptToken } = {}) {
  const start = performance.now();
  const home = env.DTODO_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'dtools', 'dtodo');
  let parsed, result, failure;
  const wrikeClient = credentials => {
    const client = new WrikeClient({ ...credentials, fetchImpl });
    if (env.DTODO_DEBUG === '1') {
      const suffix = credentials.token.length > 5 ? `…${credentials.token.slice(-5)}` : '[redacted]';
      stderr(`dtodo: Wrike host=${credentials.host} token=${suffix}`);
    }
    return client;
  };
  try {
    try { parsed = parseArgs(args); }
    catch (error) { error.usageCode = 'invalid_arguments'; throw error; }
    if (parsed.command === 'help') { stdout(HELP); return 0; }
    if (parsed.command === 'login') {
      if (parsed.options.source === 'solarwinds') {
        const assignee = solarwindsAssignee(parsed.options.assignee || env.SOLARWINDS_ASSIGNEE);
        const host = solarwindsHost(parsed.options.host || env.SOLARWINDS_HOST || undefined);
        const token = env.SOLARWINDS_TOKEN || await tokenPrompt({ source: 'solarwinds' });
        const state = { version: 1, token, host, assignee };
        // Verify the token's access with a one-row read; do not print or cache the ticket.
        await new SolarWindsClient({ ...state, fetchImpl }).getPage(1, 1);
        await saveCredentials(home, state, 'solarwinds');
      } else {
        const state = { version: 1, token: env.WRIKE_TOKEN || await tokenPrompt(), host: parsed.options.host || env.WRIKE_HOST || 'www.wrike.com' };
        if (!state.token) throw new Error('A Wrike token is required.');
        // Validate before any request or credential write, including token characters.
        const credentials = await resolveCredentials(home, { WRIKE_TOKEN: state.token, WRIKE_HOST: state.host });
        await wrikeClient(credentials).currentUser();
        await saveCredentials(home, credentials);
      }
      result = { status: 'signed_in' };
    } else if (parsed.command === 'logout') {
      await logout(home, parsed.options.source);
      result = { status: 'signed_out', environmentTokenActive: Boolean(parsed.options.source === 'solarwinds' ? env.SOLARWINDS_TOKEN : env.WRIKE_TOKEN) };
    } else {
      result = parsed.command === 'usage' ? await usageSummary(home, parsed.options) : await readTasks(parsed, {
        things, wrike: { list: async options => wrikeClient(await resolveCredentials(home, env)).list(options) },
        solarwinds: { list: async options => new SolarWindsClient({ ...await resolveSolarWindsCredentials(home, env), fetchImpl }).list(options) },
      });
    }
    stdout(JSON.stringify(result, null, 2));
  } catch (error) {
    failure = error;
    stderr(`dtodo: ${error.message}`);
  } finally {
    if (parsed?.command !== 'help' && parsed?.command !== 'usage' && args[0] !== 'usage' && env.DTODO_USAGE_LOG !== '0') {
      try { await appendUsage(home, usageEvent({ parsed, command: args[0], result, error: failure, durationMs: performance.now() - start })); }
      catch { stderr('dtodo: Usage logging unavailable.'); }
    }
  }
  return failure ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main();
