'use strict';
// A caller that hangs up before the answer: the request and its outcome must
// still be in the log. Discord is a real local server here.
// Run: node --test test/caller-gone.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.DISCORD_BOT_TOKEN = 'test-token';
process.env.RELAY_SHARED_SECRET = 'wildcard-secret-for-tests';

const { app } = require('../server.js');

const CH = '100000000000000999';
const listen = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler).listen(0, () => resolve(s));
});
const until = async (ready, what) => {
  const deadline = Date.now() + 3000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('a caller that hangs up', async (t) => {
  let answer = null; // answers the Discord call that is being held
  const discord = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      answer = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
    });
  });
  const relay = await listen(app);
  const original = { fetch: global.fetch, log: console.log, error: console.error };
  global.fetch = (url, opts) => original.fetch(
    String(url).replace('https://discord.com/api/v10', `http://127.0.0.1:${discord.address().port}`), opts);
  let logged = [];
  console.log = (...a) => { logged.push(a.join(' ')); };
  console.error = () => {};
  t.after(() => {
    Object.assign(console, { log: original.log, error: original.error });
    global.fetch = original.fetch;
    for (const s of [discord, relay]) { s.closeAllConnections(); s.close(); }
  });

  const lines = (word) => logged.filter((l) => l.includes(word));
  const post = (signal) => original.fetch(`http://127.0.0.1:${relay.address().port}/reply`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Relay-Auth': 'wildcard-secret-for-tests',
      'X-Relay-Source': 'ATL1',
    },
    body: JSON.stringify({ channelId: CH, content: 'hi' }),
    signal,
  });
  const hangUp = async () => {
    logged = [];
    answer = null;
    const caller = new AbortController();
    const gone = assert.rejects(post(caller.signal));
    await until(() => answer, 'the relay to call Discord');
    caller.abort();
    await gone;
    await until(() => lines('RELAY_GONE').length, 'RELAY_GONE');
    assert.match(lines('RELAY_GONE')[0], /RELAY_GONE POST path=\/reply ms=\d+ caller=legacy-shared source=ATL1 xff=-/);
    assert.equal(lines('RELAY_REQ').length, 0, 'the outcome is not known yet');
  };

  for (const [what, status, want] of [
    ['a post that went through', 200, /RELAY_REQ status=200 POST path=\/reply .*origin=discord .*caller_gone=true$/],
    ['a post Discord failed', 500, /RELAY_REQ status=502 POST path=\/reply .*origin=relay .*caller_gone=true$/],
  ]) {
    await t.test(`${what} is logged once, with its outcome`, async () => {
      await hangUp();
      answer(status, { id: 'm1' });
      await until(() => lines('RELAY_REQ').length, 'RELAY_REQ');
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(lines('RELAY_REQ').length, 1);
      assert.match(lines('RELAY_REQ')[0], want);
      assert.equal(lines('RELAY_GONE').length, 1);
    });
  }

  await t.test('a caller that waits gets one line and no mention of leaving', async () => {
    logged = [];
    answer = null;
    const pending = post();
    await until(() => answer, 'the relay to call Discord');
    answer(200, { id: 'm1' });
    assert.equal((await pending).status, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(lines('RELAY_REQ').length, 1);
    assert.doesNotMatch(logged.join('\n'), /caller_gone|RELAY_GONE/);
  });
});
