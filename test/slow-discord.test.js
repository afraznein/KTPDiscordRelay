'use strict';
// A budgeted caller against a Discord that is slow, rate limiting, or failing
// after it has already posted. Discord is a real local server here, so an abort
// behaves as it does in production: the message stays posted.
// Run: node --test test/slow-discord.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.DISCORD_BOT_TOKEN = 'test-token';
process.env.RELAY_SHARED_SECRET = 'wildcard-secret-for-tests';

const { app } = require('../server.js');

const CH = '100000000000000999';
const DM = '100000000000000444';
const MSG = '100000000000000555';
const USER = '100000000000000777';
const GUILD = '300000000000000000';
const SLACK_MS = 250; // what the test machine may add on top of the budget

const listen = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler).listen(0, () => resolve(s));
});

test('slow discord', async (t) => {
  let script = null;
  let calls = [];
  let posted = [];
  const discord = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      const path = req.url;
      calls.push(`${req.method} ${path}`);
      const { status = 200, body = {}, headers = {}, afterMs = 0, commits = false } = script(calls.length, path);
      if (commits) posted.push(path);
      setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      }, afterMs);
    });
  });
  const relay = await listen(app);
  const discordBase = `http://127.0.0.1:${discord.address().port}`;
  const base = `http://127.0.0.1:${relay.address().port}`;
  const original = { fetch: global.fetch, log: console.log, warn: console.warn, error: console.error };
  global.fetch = (url, opts) => original.fetch(String(url).replace('https://discord.com/api/v10', discordBase), opts);
  console.log = console.warn = console.error = () => {};
  t.after(() => {
    global.fetch = original.fetch;
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
    for (const s of [discord, relay]) { s.closeAllConnections(); s.close(); }
  });

  const ask = async (path, { method = 'GET', body, budget } = {}) => {
    calls = [];
    posted = [];
    const t0 = Date.now();
    const r = await original.fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'X-Relay-Auth': 'wildcard-secret-for-tests',
        ...(budget !== undefined ? { 'X-Relay-Budget-Ms': String(budget) } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await r.json();
    return { status: r.status, headers: r.headers, json, elapsed: Date.now() - t0 };
  };
  const reply = (budget) => ask('/reply', { method: 'POST', body: { channelId: CH, content: 'hi' }, budget });
  const limited = (secs) => ({ status: 429, body: { retry_after: secs }, headers: { 'retry-after': String(secs) } });
  const within = (r, budget) => assert.ok(r.elapsed <= budget + SLACK_MS, `answered after ${r.elapsed} ms of ${budget}`);

  await t.test('a post Discord accepts and answers too late is reported in time, as may have posted', async () => {
    script = () => ({ commits: true, afterMs: 3000, body: { id: MSG } });
    const r = await reply(1000);
    assert.equal(r.status, 504);
    assert.equal(r.json.may_have_posted, true);
    assert.equal(posted.length, 1);
    within(r, 1000);
  });

  await t.test('a slow resend after a 429 also ends inside the budget', async () => {
    script = (n) => (n === 1 ? limited(0.5) : { commits: true, afterMs: 4000, body: { id: MSG } });
    const r = await reply(2500);
    assert.equal(r.status, 504);
    assert.equal(r.json.may_have_posted, true);
    assert.equal(calls.length, 2);
    within(r, 2500);
  });

  await t.test('a 429 whose resend would have no time to finish is given up, and nothing posted', async () => {
    script = (n) => (n === 1 ? limited(1) : { commits: true, body: { id: MSG } });
    const r = await reply(2000);
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '1');
    assert.equal(r.json.may_have_posted, false);
    assert.equal(posted.length, 0);
    assert.equal(calls.length, 1);
    within(r, 500);
  });

  await t.test('a post Discord accepts and then fails with a 500 may have posted, and is not resent', async () => {
    script = () => ({ commits: true, status: 500, body: { message: 'oops' } });
    const r = await reply(8000);
    assert.equal(r.status, 502);
    assert.equal(r.json.may_have_posted, true);
    assert.equal(posted.length, 1);
  });

  await t.test('a budget of zero sends nothing and says so', async () => {
    script = () => ({ commits: true, body: { id: MSG } });
    const r = await reply(0);
    assert.equal(r.status, 504);
    assert.equal(r.json.may_have_posted, false);
    assert.equal(calls.length, 0);
  });

  await t.test('/dm: opening the channel used the budget, so the message is not sent', async () => {
    script = (_n, path) => (path === '/users/@me/channels'
      ? { afterMs: 1000, body: { id: DM } }
      : { commits: true, afterMs: 3000, body: { id: MSG } });
    const r = await ask('/dm', { method: 'POST', body: { userId: USER, content: 'hi' }, budget: 2000 });
    assert.equal(r.status, 504);
    assert.equal(r.json.step, 'send_dm');
    assert.equal(r.json.may_have_posted, false);
    assert.equal(posted.length, 0);
    assert.equal(calls.length, 1);
  });

  await t.test('/dm: a slow send inside the budget still may have posted', async () => {
    script = (_n, path) => (path === '/users/@me/channels'
      ? { body: { id: DM } }
      : { commits: true, afterMs: 4000, body: { id: MSG } });
    const r = await ask('/dm', { method: 'POST', body: { userId: USER, content: 'hi' }, budget: 1800 });
    assert.equal(r.status, 504);
    assert.equal(r.json.may_have_posted, true);
    assert.equal(posted.length, 1);
    within(r, 1800);
  });

  await t.test('a read that hangs, or keeps failing, stops at the budget', async () => {
    script = () => ({ afterMs: 4000 });
    const hung = await ask(`/channel/${CH}`, { budget: 1000 });
    assert.equal(hung.status, 504);
    assert.equal(hung.json.may_have_posted, undefined);
    within(hung, 1000);

    script = () => ({ status: 503 });
    const failing = await ask(`/channel/${CH}`, { budget: 2000 });
    assert.equal(failing.status, 502);
    assert.equal(calls.length, 1, 'the pause plus a resend does not fit');
  });

  await t.test('a DELETE stopped by the budget after a 5xx says its outcome is unknown', async () => {
    script = () => ({ status: 503 });
    const r = await ask(`/delete/${CH}/${MSG}`, { method: 'DELETE', budget: 2000 });
    assert.equal(r.status, 502);
    assert.equal(r.json.outcome_unknown, true);
    assert.equal(calls.length, 1);
  });

  await t.test('/reactions stops looking up roles when the budget is short, and marks the answer partial', async () => {
    const users = Array.from({ length: 12 }, (_, i) => ({ id: String(100000000000001000n + BigInt(i)), username: `u${i}` }));
    script = (_n, path) => {
      if (path.includes('/reactions/')) return { body: users };
      if (path.includes('/members/')) return { afterMs: 800, body: { roles: ['r1'] } };
      return { body: { id: CH, guild_id: GUILD } };
    };
    const r = await ask(`/reactions?channelId=${CH}&messageId=${MSG}&emoji=x`, { budget: 3000 });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-relay-partial'), 'true');
    assert.deepEqual(r.json[0].roles, ['r1']);
    assert.equal(r.json[11].roles, null);
    within(r, 3000);
  });

  await t.test('without a budget a slow post is still waited for, and a failing read still resent', async () => {
    script = () => ({ commits: true, afterMs: 1500, body: { id: MSG } });
    const slow = await reply();
    assert.equal(slow.status, 200);

    script = (n) => (n < 3 ? { status: 503 } : { body: { id: CH } });
    const read = await ask(`/channel/${CH}`);
    assert.equal(read.status, 200);
    assert.equal(calls.length, 3);
  });
});
