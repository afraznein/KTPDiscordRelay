'use strict';
// On SIGTERM a request waiting out a 429 answers at once instead of being killed
// mid-wait. Its own file because beginDrain() cannot be undone in a process.
// global.fetch is stubbed so nothing reaches Discord.
// Run: node --test test/drain.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.DISCORD_BOT_TOKEN = 'test-token';
process.env.RELAY_SHARED_SECRET = 'wildcard-secret-for-tests';

const { app, beginDrain } = require('../server.js');

const CH = '100000000000000999';

test('drain', async (t) => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const originalFetch = global.fetch;
  const originalError = console.error;
  const originalLog = console.log;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ retry_after: 20 }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '20' },
    });
  };
  console.error = () => {};
  console.log = () => {};
  t.after(() => {
    global.fetch = originalFetch;
    console.error = originalError;
    console.log = originalLog;
    server.close();
  });
  const reply = () => originalFetch(`${base}/reply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Relay-Auth': 'wildcard-secret-for-tests' },
    body: JSON.stringify({ channelId: CH, content: 'hi' }),
  });

  await t.test('a request waiting on a 429 answers 429 as soon as the drain starts', async () => {
    const t0 = Date.now();
    const pending = reply();
    setTimeout(beginDrain, 200);
    const r = await pending;
    const elapsed = Date.now() - t0;
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '20');
    assert.equal((await r.json()).may_have_posted, false);
    assert.equal(calls, 1);
    assert.ok(elapsed < 2000, `answered after ${elapsed} ms`);
  });

  await t.test('once draining, a new 429 is not waited on', async () => {
    calls = 0;
    const t0 = Date.now();
    const r = await reply();
    assert.equal(r.status, 429);
    assert.equal(calls, 1);
    assert.ok(Date.now() - t0 < 1000);
  });
});
