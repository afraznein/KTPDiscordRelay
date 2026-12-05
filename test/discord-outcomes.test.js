'use strict';
// What a caller is told when Discord fails part-way: a body that stalls or does
// not parse, a resent DELETE, a failed role lookup, the two /dm steps, a 429
// with no retry time, transport errors and the 429 attempt cap.
// global.fetch is stubbed so nothing reaches Discord.
// Run: node --test test/discord-outcomes.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.DISCORD_BOT_TOKEN = 'test-token';
process.env.RELAY_SHARED_SECRET = 'wildcard-secret-for-tests';

const { app, fetchWithRetries, DiscordError } = require('../server.js');

const CH = '100000000000000999';
const MSG = '100000000000000555';
const USER = '100000000000000777';
const GUILD = '300000000000000000';
const AUTH = { 'X-Relay-Auth': 'wildcard-secret-for-tests' };

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
function timeoutError() {
  const e = new Error('The operation was aborted due to timeout');
  e.name = 'TimeoutError';
  return e;
}
// Headers arrive, then the body fails part-way.
function stalledBody(status) {
  return new Response(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('{"id":'));
      setTimeout(() => c.error(timeoutError()), 5);
    },
  }), { status, headers: { 'content-type': 'application/json' } });
}

test('discord outcomes', async (t) => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const originalFetch = global.fetch;
  const originalWarn = console.warn;
  const originalError = console.error;
  const originalLog = console.log;
  let calls = [];
  let responder = null;
  let warned = [];
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
    return responder(calls.length, String(url));
  };
  console.warn = (...a) => { warned.push(a.map(String).join(' ')); };
  console.error = () => {};
  console.log = () => {};
  t.after(() => {
    global.fetch = originalFetch;
    console.warn = originalWarn;
    console.error = originalError;
    console.log = originalLog;
    server.close();
  });

  const req = (path, { method = 'GET', body } = {}) =>
    originalFetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...AUTH },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const reply = (body) => req('/reply', { method: 'POST', body });
  const reactions = () => req(`/reactions?channelId=${CH}&messageId=${MSG}&emoji=%F0%9F%91%8D`);

  await t.test('a write whose 200 body stalls is a 504 that may have posted, not a 500', async () => {
    calls = [];
    responder = () => stalledBody(200);
    const r = await reply({ channelId: CH, content: 'hi' });
    assert.equal(r.status, 504);
    const j = await r.json();
    assert.equal(j.error, 'discord_timeout');
    assert.equal(j.discord_status, 200);
    assert.equal(j.may_have_posted, true);
    assert.equal(calls.length, 1, 'a write is never resent');
  });

  await t.test('a 200 whose body is not JSON is a 502 from Discord, not a relay 500', async () => {
    calls = [];
    responder = (_n, url) => {
      if (/\/channels\/\d+$/.test(url)) return json(200, { id: CH, guild_id: GUILD });
      return new Response('<html>oops</html>', { status: 200 });
    };
    const r = await reactions();
    assert.equal(r.status, 502);
    const j = await r.json();
    assert.equal(j.error, 'discord_unavailable');
    assert.equal(j.discord_status, 200);
  });

  await t.test('a DELETE that failed with a 5xx and then finds nothing answers 204', async () => {
    calls = [];
    responder = (n) => n === 1 ? json(500, {}) : json(404, { message: 'Unknown Message', code: 10008 });
    const r = await req(`/delete/${CH}/${MSG}`, { method: 'DELETE' });
    assert.equal(r.status, 204);
    assert.equal(calls.length, 2);
  });

  await t.test('a DELETE that finds nothing on the first try is still a 404', async () => {
    calls = [];
    responder = () => json(404, { message: 'Unknown Message', code: 10008 });
    const r = await req(`/delete/${CH}/${MSG}`, { method: 'DELETE' });
    assert.equal(r.status, 404);
    assert.equal(r.headers.get('x-relay-origin'), 'discord');
    assert.equal(calls.length, 1);
  });

  await t.test('a DELETE that never gets an answer says its outcome is unknown', async () => {
    calls = [];
    responder = () => json(503, {});
    const r = await req(`/delete/${CH}/${MSG}`, { method: 'DELETE' });
    assert.equal(r.status, 502);
    const j = await r.json();
    assert.equal(j.outcome_unknown, true);
    assert.equal(j.may_have_posted, undefined);
    assert.equal(calls.length, 3);
  });

  await t.test('a failed channel lookup gives roles null and X-Relay-Partial, not roles []', async () => {
    calls = [];
    warned = [];
    responder = (_n, url) => {
      if (/\/channels\/\d+$/.test(url)) return json(403, { message: 'Missing Access', code: 50001 });
      if (url.includes('/reactions/')) return json(200, [{ id: USER, username: 'u' }]);
      return json(200, { roles: ['r1'] });
    };
    const r = await reactions();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-relay-partial'), 'true');
    assert.deepEqual((await r.json())[0].roles, null);
    assert.equal(warned.filter((l) => l.includes('roles unknown')).length, 1);
  });

  await t.test('a rate-limited member lookup gives roles null; a member who left gives []', async () => {
    calls = [];
    const left = '100000000000000888';
    responder = (_n, url) => {
      if (/\/channels\/\d+$/.test(url)) return json(200, { id: CH, guild_id: GUILD });
      if (url.includes('/reactions/')) return json(200, [{ id: USER, username: 'a' }, { id: left, username: 'b' }]);
      if (url.endsWith(`/members/${left}`)) return json(404, { message: 'Unknown Member', code: 10007 });
      return json(429, { retry_after: 120 }, { 'retry-after': '120' });
    };
    const r = await reactions();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-relay-partial'), 'true');
    const out = await r.json();
    assert.equal(out[0].roles, null);
    assert.deepEqual(out[1].roles, []);
  });

  await t.test('every lookup answering leaves no partial header', async () => {
    calls = [];
    responder = (_n, url) => {
      if (/\/channels\/\d+$/.test(url)) return json(200, { id: CH, guild_id: GUILD });
      if (url.includes('/reactions/')) return json(200, [{ id: USER, username: 'a' }]);
      return json(200, { roles: ['r1'] });
    };
    const r = await reactions();
    assert.equal(r.headers.get('x-relay-partial'), null);
    assert.deepEqual((await r.json())[0].roles, ['r1']);
  });

  await t.test('/dm: a timeout opening the DM channel cannot have posted', async () => {
    calls = [];
    responder = () => { throw timeoutError(); };
    const r = await req('/dm', { method: 'POST', body: { userId: USER, content: 'hi' } });
    assert.equal(r.status, 504);
    const j = await r.json();
    assert.equal(j.ok, false);
    assert.equal(j.step, 'create_dm_channel');
    assert.equal(j.may_have_posted, false);
    assert.equal(calls.length, 1);
  });

  await t.test('/dm: a timeout sending the message may have posted', async () => {
    calls = [];
    responder = (n) => {
      if (n === 1) return json(200, { id: '100000000000000444' });
      throw timeoutError();
    };
    const r = await req('/dm', { method: 'POST', body: { userId: USER, content: 'hi' } });
    assert.equal(r.status, 504);
    const j = await r.json();
    assert.equal(j.step, 'send_dm');
    assert.equal(j.may_have_posted, true);
  });

  await t.test('a 429 with no retry time is resent once, then returned', async () => {
    calls = [];
    responder = () => new Response('<html>blocked</html>', { status: 429 });
    const r = await reply({ channelId: CH, content: 'hi' });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
    assert.equal((await r.json()).may_have_posted, false);
    assert.equal(calls.length, 2);
  });

  await t.test('a 429 that keeps coming stops at the attempt cap', async () => {
    calls = [];
    responder = () => json(429, { retry_after: 0.001 }, { 'retry-after': '0.001' });
    const r = await reply({ channelId: CH, content: 'hi' });
    assert.equal(r.status, 429);
    assert.equal(calls.length, 10);
  });

  await t.test('a transport error is retried on a GET and reported as 502 on a write', async () => {
    calls = [];
    responder = (n) => {
      if (n === 1) throw new TypeError('fetch failed');
      return json(200, { ok: true });
    };
    const g = await fetchWithRetries('https://discord.test/x', { method: 'GET' }, { retries: 2, backoffMs: 1 });
    assert.equal(g.status, 200);
    assert.equal(calls.length, 2);

    calls = [];
    responder = () => { throw new TypeError('fetch failed'); };
    await assert.rejects(
      fetchWithRetries('https://discord.test/x', { method: 'POST' }, { retries: 2, backoffMs: 1 }),
      (e) => e instanceof DiscordError && e.kind === 'transport' && e.isWrite === true,
    );
    assert.equal(calls.length, 1);
    const r = await reply({ channelId: CH, content: 'hi' });
    assert.equal(r.status, 502);
    const j = await r.json();
    assert.equal(j.discord_status, null);
    assert.equal(j.may_have_posted, true);
  });
});
