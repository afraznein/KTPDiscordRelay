'use strict';
// What happens at the edges of a request: body parsing after auth, the
// X-Relay-Origin header, and the per-request RELAY_REQ line.
// global.fetch is stubbed so nothing reaches Discord.
// Run: node --test test/request-edges.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.DISCORD_BOT_TOKEN = 'test-token';
process.env.RELAY_SHARED_SECRET = 'wildcard-secret-for-tests';

const { app } = require('../server.js');

const CH = '100000000000000999';
const SECRET = 'wildcard-secret-for-tests';

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('request edges', async (t) => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const originalFetch = global.fetch;
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  let calls = [];
  let responder = () => json(200, { id: 'm1' });
  let logged = [];
  let warned = [];
  let errored = [];
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
    return responder(calls.length, String(url));
  };
  console.log = (...a) => { logged.push(a.join(' ')); };
  console.warn = (...a) => { warned.push(a.join(' ')); };
  console.error = (...a) => { errored.push(a.map(String).join(' ')); };
  t.after(() => {
    global.fetch = originalFetch;
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
    server.close();
  });
  const reset = () => { calls = []; logged = []; warned = []; errored = []; };

  const raw = (path, { method = 'POST', body, headers = {} } = {}) =>
    originalFetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(body !== undefined ? { body } : {}),
    });
  const reqLines = () => logged.filter((l) => l.includes('RELAY_REQ'));

  await t.test('malformed JSON without a secret is a 401, and the body is never parsed', async () => {
    reset();
    const r = await raw('/reply', { body: '{"channelId": ' });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await r.json(), { error: 'unauthorized' });
    assert.equal(errored.length, 0);
  });

  await t.test('malformed JSON with the secret is a JSON 400 invalid_json and one refusal line', async () => {
    reset();
    const r = await raw('/reply', { body: '{"channelId": ', headers: { 'X-Relay-Auth': SECRET } });
    assert.equal(r.status, 400);
    assert.match(r.headers.get('content-type'), /application\/json/);
    assert.equal(r.headers.get('x-relay-origin'), 'relay');
    assert.deepEqual(await r.json(), { error: 'invalid_json' });
    assert.equal(calls.length, 0);
    const refused = warned.filter((l) => l.includes('RELAY_REFUSED'));
    assert.equal(refused.length, 1);
    assert.match(refused[0], /status=400 POST path=\/reply reason="invalid_json" caller=legacy-shared/);
    assert.equal(errored.length, 0, 'no stack trace');
  });

  await t.test('an oversized body is a JSON 413 with the secret and a 401 without it', async () => {
    reset();
    const big = JSON.stringify({ channelId: CH, content: 'x'.repeat(150 * 1024) });
    const authed = await raw('/reply', { body: big, headers: { 'X-Relay-Auth': SECRET } });
    assert.equal(authed.status, 413);
    assert.deepEqual(await authed.json(), { error: 'payload_too_large' });
    const anon = await raw('/reply', { body: big });
    assert.equal(anon.status, 401);
    assert.equal(calls.length, 0);
  });

  await t.test('a Discord 401 is passed through marked discord; a relay 401 is marked relay', async () => {
    reset();
    responder = () => json(401, { message: '401: Unauthorized', code: 0 });
    const viaDiscord = await raw('/reply', {
      body: JSON.stringify({ channelId: CH, content: 'hi' }),
      headers: { 'X-Relay-Auth': SECRET },
    });
    assert.equal(viaDiscord.status, 401);
    assert.equal(viaDiscord.headers.get('x-relay-origin'), 'discord');
    const relay = await raw('/reply', {
      body: JSON.stringify({ channelId: CH, content: 'hi' }),
      headers: { 'X-Relay-Auth': 'wrong' },
    });
    assert.equal(relay.status, 401);
    assert.equal(relay.headers.get('x-relay-origin'), 'relay');
    assert.equal(warned.filter((l) => l.includes('RELAY_REFUSED')).length, 1, 'only the relay 401 is a refusal');
  });

  await t.test('every request gets one RELAY_REQ line with outcome, caller and source', async () => {
    reset();
    responder = () => json(200, { id: 'm1' });
    const r = await raw('/reply', {
      body: JSON.stringify({ channelId: CH, content: 'hi' }),
      headers: { 'X-Relay-Auth': SECRET, 'X-Relay-Source': 'ATL1', 'X-Forwarded-For': '203.0.113.7' },
    });
    assert.equal(r.status, 200);
    const lines = reqLines();
    assert.equal(lines.length, 1);
    assert.equal(logged.length, 1, 'nothing else is logged for a request that worked');
    assert.match(lines[0], /RELAY_REQ status=200 POST path=\/reply ms=\d+ origin=discord caller=legacy-shared source=ATL1 xff=203\.0\.113\.7/);
    assert.ok(!logged.join('\n').includes(SECRET));
  });

  await t.test('a source label outside the allowed characters is logged as invalid, not echoed', async () => {
    reset();
    await raw('/reply', {
      body: JSON.stringify({ channelId: CH, content: 'hi' }),
      headers: { 'X-Relay-Auth': SECRET, 'X-Relay-Source': 'a b"c' },
    });
    const lines = reqLines();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /source=invalid xff=-/);
    assert.ok(!lines[0].includes('b"c'));
  });

  await t.test('a refused id logs its length, never its value', async () => {
    reset();
    const r = await raw('/reply', {
      body: JSON.stringify({ channelId: '"12345"', content: 'hi' }),
      headers: { 'X-Relay-Auth': SECRET },
    });
    assert.equal(r.status, 400);
    const refused = warned.filter((l) => l.includes('RELAY_REFUSED'));
    assert.equal(refused.length, 1);
    assert.match(refused[0], /reason="invalid_id" field=channelId len=7 caller=legacy-shared/);
    assert.ok(!refused[0].includes('12345'));
    assert.match(reqLines()[0], /status=400 POST path=\/reply .* origin=relay/);
  });

  await t.test('an unknown path is a JSON 404 from the relay', async () => {
    reset();
    const r = await raw('/nope', { method: 'GET' });
    assert.equal(r.status, 404);
    assert.equal(r.headers.get('x-relay-origin'), 'relay');
    assert.match(r.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await r.json(), { error: 'not_found' });
  });

  await t.test('a healthy /health is not logged', async () => {
    reset();
    const r = await raw('/health', { method: 'GET' });
    assert.equal(r.status, 200);
    assert.equal(reqLines().length, 0);
  });
});
