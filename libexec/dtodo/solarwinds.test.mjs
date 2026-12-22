import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SolarWindsClient } from './solarwinds.mjs';
import { main, parseArgs, readTasks } from './todo.mjs';

const config = { token: 'fake.jwt.token', assignee: ' agent@example.test ', host: 'apieu.samanage.com' };
const ticket = (id = 1, changes = {}) => ({
  id, name: 'Ticket title', state: 'In Progress',
  assignee: { is_user: 'true', email: 'Agent@example.test' },
  href: `https://app.samanage.com/incidents/${id}`,
  href_account_domain: `https://work.example.test/incidents/${id}`,
  due_at: '2026-10-23T00:00:00.000+01:00', ...changes,
});
const reply = (body, headers) => new Response(JSON.stringify(body), { headers });

test('SolarWinds reads regional incident pages and returns only unfinished personal assignments', async () => {
  const requests = [];
  const pages = [
    reply([ticket(), ticket(2, { assignee: { is_user: true, email: 'other@example.test' } }), ticket(3, { state: 'Resolved' }),
      ticket(4, { assignee: { is_user: false, email: 'agent@example.test' } }), ticket(5, { assignee: null }),
      ticket(6, { state: 'Closed' }), ticket(7, { state: 'Canceled' })], { 'X-Total-Pages': '2' }),
    reply([ticket(), ticket('8', { is_service_request: true, due_at: null, href_account_domain: null })], { 'X-Total-Pages': '2' }),
  ];
  const client = new SolarWindsClient({ ...config, fetchImpl: async (url, options) => {
    requests.push({ url, options }); return pages.shift();
  } });
  const result = await client.list({ limit: 20 });
  assert.deepEqual(result.coverage, { pages: 2, complete: true, reason: 'exhausted' });
  assert.deepEqual(result.tasks.map(task => task.id), ['1', '8']);
  assert.deepEqual(result.tasks[0], { source: 'solarwinds', id: '1', title: 'Ticket title', status: 'open',
    sourceStatus: 'In Progress', dueDate: '2026-10-23', project: null, projectIds: [], url: ticket().href_account_domain });
  assert.equal(result.tasks[1].dueDate, null);
  assert.equal(result.tasks[1].url, ticket('8').href);
  for (const [index, { url, options }] of requests.entries()) {
    assert.equal(url.href, `https://apieu.samanage.com/incidents.json?page=${index + 1}&per_page=20&layout=short`);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(options.headers, { 'X-Samanage-Authorization': `Bearer ${config.token}`, Accept: 'application/vnd.samanage.v2.1+json' });
  }
});

test('SolarWinds reports capped coverage and never follows returned pagination URLs', async () => {
  const requests = [];
  const client = new SolarWindsClient({ ...config, fetchImpl: async url => {
    requests.push(url.href);
    return reply([], url.searchParams.get('page') === '1' ? { Link: '<https://other.example.test/>; rel="next"' } : {});
  } });
  assert.deepEqual((await client.list({ maxPages: 1 })).coverage, { pages: 1, complete: false, reason: 'max_pages' });
  assert.deepEqual((await client.list()).coverage, { pages: 2, complete: true, reason: 'exhausted' });
  assert.deepEqual(requests.map(url => new URL(url).hostname), Array(3).fill(config.host));
  assert.equal(new URL(requests.at(-1)).searchParams.get('page'), '2');
});

test('SolarWinds rejects invalid configuration and sanitizes request errors', async () => {
  for (const changes of [{ token: '' }, { token: 'fake\r\ntoken' }, { assignee: '' }, { host: 'evil.example' }]) {
    assert.throws(() => new SolarWindsClient({ ...config, ...changes }), /SOLARWINDS_/);
  }
  const client = new SolarWindsClient({ ...config, fetchImpl: async () => ({ ok: false, status: 401, json: () => assert.fail('do not read error body') }) });
  await assert.rejects(client.list(), { usageCode: 'http_401', message: 'SolarWinds returned HTTP 401. Check token, region, and access.' });
  client.fetch = async () => { throw new Error(config.token); };
  await assert.rejects(client.list(), { usageCode: 'network', message: 'SolarWinds request failed or timed out.' });
  for (const [body, headers] of [[{}], [[ticket(1, { due_at: '2026-02-30' })]],
    [[ticket(1, { href_account_domain: 'javascript:alert(1)', href: null })]], [[], { 'X-Total-Pages': 'invalid' }]]) {
    client.fetch = async () => reply(body, headers);
    await assert.rejects(client.list(), /SolarWinds/);
  }
});

test('SolarWinds is an explicit source, with local calendar filtering and no dependency on Wrike or Things', async () => {
  const solarwinds = new SolarWindsClient({ ...config, fetchImpl: async () => reply([
    ticket(), ticket(2, { due_at: '2026-10-22' }), ticket(3, { due_at: null }),
  ]) });
  for (const [mode, id] of [['today', '1'], ['overdue', '2']]) {
    const result = await readTasks(parseArgs([mode, '--source', 'solarwinds']), { solarwinds, now: new Date(2026, 9, 23) });
    assert.deepEqual(result.tasks.map(task => task.id), [id]);
    assert.deepEqual(Object.keys(result.coverage.sources), ['solarwinds']);
  }
  const output = [];
  const options = {
    env: { SOLARWINDS_TOKEN: config.token, SOLARWINDS_ASSIGNEE: config.assignee, DTODO_DEBUG: '1', DTODO_USAGE_LOG: '0' },
    stdout: value => output.push(value), stderr: message => assert.fail(message), things: () => assert.fail('do not read Things'),
    fetchImpl: async url => { assert.equal(url.hostname, 'api.samanage.com'); return reply([ticket()]); },
  };
  assert.equal(await main(['list', '--source', 'solarwinds'], options), 0);
  assert.equal(JSON.parse(output[0]).tasks[0].source, 'solarwinds');
  assert.ok(!output[0].includes(config.token));
});
