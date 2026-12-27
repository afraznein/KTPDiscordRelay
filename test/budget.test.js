'use strict';
// X-Relay-Budget-Ms (a caller's own wait limit on a rate-limited request) and
// the one-line log for requests the relay refuses itself.
// global.fetch is stubbed so nothing reaches Discord.
// Run: node --test test/budget.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.DISCORD_BOT_TOKEN = 'test-token';
process.env.RELAY_SHARED_SECRET = 'wildcard-secret-for-tests';
process.env.RELAY_KEYS_JSON = JSON.stringify([
  { id: 'scoped-test', secret: 'scoped-secret-1', mentions: ['1111111111111111111'] },
]);

const { app } = require('../server.js');

const CH = '100000000000000999';
const AUTH = { 'X-Relay-Auth': 'wildcard-secret-for-tests' };

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('caller budget and refusal logging', async (t) => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const originalFetch = global.fetch;
  const originalWarn = console.warn;
  let calls = [];
  let responder = null;
  let warned = [];
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
    return responder(calls.length, String(url));
  };
  console.warn = (...args) => { warned.push(args.join(' ')); };
  t.after(() => {
    global.fetch = originalFetch;
    console.warn = originalWarn;
    server.close();
  });

  const reply = (body, headers = {}) =>
    originalFetch(`${base}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...AUTH, ...headers },
      body: JSON.stringify(body),
    });
  const refusals = () => warned.filter((l) => l.includes('RELAY_REFUSED'));

  await t.test('a 429 longer than the stated budget is answered at once, not held', async () => {
    calls = [];
    responder = () => json(429, { retry_after: 6 }, { 'retry-after': '6' });
    const t0 = Date.now();
    const r = await reply({ channelId: CH, content: 'hi' }, { 'X-Relay-Budget-Ms': '1000' });
    const elapsed = Date.now() - t0;
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '6');
    const j = await r.json();
    assert.equal(j.error, 'rate_limited');
    assert.equal(j.retry_after, 6);
    assert.equal(j.may_have_posted, false);
    assert.equal(calls.length, 1);
    assert.ok(elapsed < 1000, `answered after ${elapsed} ms`);
  });

  await t.test('without the header the same 429 is still held and resent', async () => {
    calls = [];
    responder = (n) => n === 1
      ? json(429, { retry_after: 0.3 }, { 'retry-after': '0.3' })
      : json(200, { id: 'm1' });
    const r = await reply({ channelId: CH, content: 'hi' });
    assert.equal(r.status, 200);
    assert.equal(calls.length, 2);
  });

  await t.test('a wait that fits inside the budget is still held', async () => {
    calls = [];
    responder = (n) => n === 1
      ? json(429, { retry_after: 0.05 }, { 'retry-after': '0.05' })
      : json(200, { id: 'm1' });
    const r = await reply({ channelId: CH, content: 'hi' }, { 'X-Relay-Budget-Ms': '2000' });
    assert.equal(r.status, 200);
    assert.equal(calls.length, 2);
  });

  await t.test('the budget counts from arrival, across several 429s', async () => {
    calls = [];
    responder = () => json(429, { retry_after: 0.2 }, { 'retry-after': '0.2' });
    const t0 = Date.now();
    const r = await reply({ channelId: CH, content: 'hi' }, { 'X-Relay-Budget-Ms': '1900' });
    const elapsed = Date.now() - t0;
    assert.equal(r.status, 429);
    assert.equal(calls.length, 2);
    assert.ok(elapsed < 1900, `answered after ${elapsed} ms`);
  });

  await t.test('a malformed budget is refused before Discord', async () => {
    calls = [];
    warned = [];
    responder = () => json(200, { id: 'm1' });
    const r = await reply({ channelId: CH, content: 'hi' }, { 'X-Relay-Budget-Ms': '5s' });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, 'invalid_budget');
    assert.equal(calls.length, 0);
    assert.equal(refusals().length, 1);
  });

  await t.test('a malformed budget without a valid secret is a 401, and /health ignores it', async () => {
    calls = [];
    for (const auth of [{}, { 'X-Relay-Auth': 'not-the-secret-xyz' }]) {
      const r = await originalFetch(`${base}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Relay-Budget-Ms': '5s', ...auth },
        body: JSON.stringify({ channelId: CH, content: 'hi' }),
      });
      assert.equal(r.status, 401);
      assert.deepEqual(await r.json(), { error: 'unauthorized' });
    }
    const health = await originalFetch(`${base}/health`, { headers: { 'X-Relay-Budget-Ms': '5s' } });
    assert.equal(health.status, 200);
    assert.equal(calls.length, 0);
  });

  await t.test('a refused id is logged with status, path and reason', async () => {
    calls = [];
    warned = [];
    const r = await reply({ channelId: '"123"', content: 'hi' });
    assert.equal(r.status, 400);
    assert.equal(calls.length, 0);
    const lines = refusals();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /status=400 POST path=\/reply reason="invalid_id" field=channelId len=5 caller=legacy-shared/);
  });

  await t.test('a wrong secret is logged as 401 and the secret is not', async () => {
    warned = [];
    const r = await originalFetch(`${base}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Relay-Auth': 'not-the-secret-xyz' },
      body: JSON.stringify({ channelId: CH, content: 'hi' }),
    });
    assert.equal(r.status, 401);
    const lines = refusals();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /status=401 POST path=\/reply reason="unauthorized" caller=-/);
    assert.ok(!warned.join('\n').includes('not-the-secret-xyz'));
    assert.ok(!warned.join('\n').includes('wildcard-secret-for-tests'));
  });

  await t.test('a mention outside a scoped caller list is logged as 403', async () => {
    calls = [];
    warned = [];
    const r = await originalFetch(`${base}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Relay-Auth': 'scoped-secret-1' },
      body: JSON.stringify({ channelId: CH, content: 'hi', allowed_mentions: { parse: ['everyone'] } }),
    });
    assert.equal(r.status, 403);
    assert.equal(calls.length, 0);
    const lines = refusals();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /status=403 POST path=\/reply reason="mention_not_allowed" caller=scoped-test/);
    assert.ok(!warned.join('\n').includes('scoped-secret-1'));
  });

  await t.test('a 4xx passed through from Discord is not logged as a relay refusal', async () => {
    calls = [];
    warned = [];
    responder = () => json(404, { message: 'Unknown Channel', code: 10003 });
    const r = await reply({ channelId: CH, content: 'hi' });
    assert.equal(r.status, 404);
    assert.equal(refusals().length, 0);
  });
});
