'use strict';
// Retry, rate-limit and error-status behaviour, plus id validation and
// /reactions paging. global.fetch is stubbed so nothing reaches Discord.
// Run: node --test test/discord-errors.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.DISCORD_BOT_TOKEN = 'test-token';
process.env.RELAY_SHARED_SECRET = 'wildcard-secret-for-tests';

const { app, fetchWithRetries, DiscordError } = require('../server.js');

const CH = '100000000000000999';
const MSG = '100000000000000555';
const AUTH = { 'X-Relay-Auth': 'wildcard-secret-for-tests' };

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('relay error handling', async (t) => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const originalFetch = global.fetch;
  let calls = [];
  let responder = null;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
    return responder(calls.length, String(url));
  };
  t.after(() => {
    global.fetch = originalFetch;
    server.close();
  });

  const req = (path, { method = 'GET', body } = {}) =>
    originalFetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...AUTH },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const reply = (body) => req('/reply', { method: 'POST', body });

  await t.test('429 then 200 on a write is resent and succeeds', async () => {
    calls = [];
    responder = (n) => n === 1
      ? json(429, { retry_after: 0.01 }, { 'retry-after': '0.01' })
      : json(200, { id: 'm1' });
    const r = await reply({ channelId: CH, content: 'hi' });
    assert.equal(r.status, 200);
    assert.equal(calls.length, 2);
  });

  await t.test('429 with only a body retry_after is honoured', async () => {
    calls = [];
    responder = (n) => n === 1 ? json(429, { retry_after: 0.01 }) : json(200, { id: 'm1' });
    const r = await reply({ channelId: CH, content: 'hi' });
    assert.equal(r.status, 200);
    assert.equal(calls.length, 2);
  });

  await t.test('a 429 that outlasts the deadline comes back as 429 with retry_after, not 500', async () => {
    calls = [];
    responder = () => json(429, { retry_after: 120 }, { 'retry-after': '120' });
    const r = await reply({ channelId: CH, content: 'hi' });
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '120');
    const j = await r.json();
    assert.equal(j.error, 'rate_limited');
    assert.equal(j.retry_after, 120);
    assert.equal(j.may_have_posted, false);
    assert.equal(calls.length, 1);
  });

  await t.test('500 on a POST is sent exactly once and reported as 502, may have posted', async () => {
    calls = [];
    responder = () => json(500, { message: 'oops' });
    const r = await reply({ channelId: CH, content: 'hi' });
    assert.equal(r.status, 502);
    const j = await r.json();
    assert.equal(j.error, 'discord_unavailable');
    assert.equal(j.discord_status, 500);
    assert.equal(j.may_have_posted, true);
    assert.equal(calls.length, 1);
  });

  await t.test('a timeout on a POST is sent exactly once and reported as 504', async () => {
    calls = [];
    responder = () => {
      const e = new Error('The operation was aborted due to timeout');
      e.name = 'TimeoutError';
      throw e;
    };
    const r = await reply({ channelId: CH, content: 'hi' });
    assert.equal(r.status, 504);
    const j = await r.json();
    assert.equal(j.error, 'discord_timeout');
    assert.equal(j.may_have_posted, true);
    assert.equal(calls.length, 1);
  });

  await t.test('500 on a GET is retried', async () => {
    calls = [];
    responder = (n) => n < 3 ? json(500, {}) : json(200, { ok: true });
    const r = await fetchWithRetries('https://discord.test/x', { method: 'GET' }, { retries: 2, backoffMs: 1 });
    assert.equal(r.status, 200);
    assert.equal(calls.length, 3);
  });

  await t.test('500 on a GET that never recovers throws an upstream DiscordError after retries', async () => {
    calls = [];
    responder = () => json(503, {});
    await assert.rejects(
      fetchWithRetries('https://discord.test/x', { method: 'GET' }, { retries: 2, backoffMs: 1 }),
      (e) => e instanceof DiscordError && e.kind === 'upstream' && e.status === 503 && e.isWrite === false,
    );
    assert.equal(calls.length, 3);
  });

  await t.test('ids that are not snowflakes are refused before Discord', async () => {
    calls = [];
    responder = () => json(200, {});
    assert.equal((await reply({ channelId: '..', content: 'hi' })).status, 400);
    assert.equal((await reply({ channelId: 12345678901234567, content: 'hi' })).status, 400);
    assert.equal((await reply({ channelId: CH, content: 'hi', referenceMessageId: '../x' })).status, 400);
    assert.equal((await req(`/message/${CH}/abc`)).status, 400);
    assert.equal((await req(`/messages?channelId=${CH}&after=..`)).status, 400);
    assert.equal((await req(`/delete/${CH}/123`, { method: 'DELETE' })).status, 400);
    assert.equal((await req('/react', { method: 'POST', body: { channelId: CH, messageId: MSG, emoji: '..' } })).status, 400);
    assert.equal((await req('/edit', { method: 'POST', body: { channelId: CH, messageId: '..', content: 'x' } })).status, 400);
    const dm = await req('/dm', { method: 'POST', body: { userId: '..', content: 'hi' } });
    assert.equal(dm.status, 400);
    assert.equal((await dm.json()).ok, false);
    const r = await reply({ channelId: '..', content: 'hi' });
    assert.deepEqual(await r.json(), { error: 'invalid_id', field: 'channelId' });
    assert.equal(calls.length, 0);
  });

  await t.test('/messages still accepts after=0, which callers page from', async () => {
    calls = [];
    responder = () => json(200, []);
    const r = await req(`/messages?channelId=${CH}&after=0&limit=100`);
    assert.equal(r.status, 200);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /after=0/);
  });

  await t.test('non-string content is refused', async () => {
    calls = [];
    responder = () => json(200, {});
    assert.equal((await reply({ channelId: CH, content: { a: 1 } })).status, 400);
    assert.equal((await req('/dm', { method: 'POST', body: { userId: CH, content: 42 } })).status, 400);
    assert.equal(calls.length, 0);
  });

  await t.test('/reactions pages past 100 reactors and looks up every role', async () => {
    calls = [];
    const reactors = Array.from({ length: 150 }, (_, i) => ({ id: String(200000000000000000n + BigInt(i)), username: `u${i}` }));
    responder = (_n, url) => {
      if (/\/channels\/\d+$/.test(url)) return json(200, { id: CH, guild_id: '300000000000000000' });
      if (url.includes('/reactions/')) {
        const after = new URL(url).searchParams.get('after');
        const start = after ? reactors.findIndex(u => u.id === after) + 1 : 0;
        return json(200, reactors.slice(start, start + 100));
      }
      if (url.includes('/members/')) return json(200, { roles: ['r1'] });
      return json(404, {});
    };
    const r = await req(`/reactions?channelId=${CH}&messageId=${MSG}&emoji=%F0%9F%91%8D`);
    assert.equal(r.status, 200);
    const out = await r.json();
    assert.equal(out.length, 150);
    assert.deepEqual(out[149], { id: reactors[149].id, username: 'u149', displayName: 'u149', roles: ['r1'] });
    const pages = calls.filter(c => c.url.includes('/reactions/'));
    assert.equal(pages.length, 2);
    assert.match(pages[1].url, new RegExp(`after=${reactors[99].id}`));
    assert.equal(calls.filter(c => c.url.includes('/members/')).length, 150);
  });
});
