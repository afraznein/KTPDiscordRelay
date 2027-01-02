'use strict';
// fetch() quotes a header value it rejects. A bot token pasted with a line break
// in it must not reach the log or the caller that way.
// Run: node --test test/token-redaction.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const FIRST = 'FAKEtokenFirstHalf';
const SECOND = 'FAKEtokenSecondHalf';
process.env.DISCORD_BOT_TOKEN = `${FIRST}\n${SECOND}\n`;
process.env.RELAY_SHARED_SECRET = 'wildcard-secret-for-tests';

const { app } = require('../server.js');

const ID = '100000000000000999';

test('a malformed bot token stays out of the log and the answer', async (t) => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const originalError = console.error;
  let errored = [];
  console.error = (...a) => { errored.push(require('node:util').format(...a)); };
  t.after(() => {
    console.error = originalError;
    server.closeAllConnections();
    server.close();
  });

  // The real fetch refuses the header before it connects, so nothing leaves here.
  const original = global.fetch;
  const rejected = [];
  global.fetch = (...a) => original(...a).catch((e) => { rejected.push(e.message); throw e; });
  t.after(() => { global.fetch = original; });

  for (const [path, body] of [
    ['/reply', { channelId: ID, content: 'hi' }],
    ['/dm', { userId: ID, content: 'hi' }],
  ]) {
    await t.test(path, async () => {
      errored = [];
      rejected.length = 0;
      const r = await original(`http://127.0.0.1:${server.address().port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Relay-Auth': 'wildcard-secret-for-tests' },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 502);
      const text = await r.text();
      assert.ok(rejected.some((m) => m.includes(FIRST)), 'control: fetch does quote the token');
      assert.match(text, /\[redacted\]/);
      assert.match(errored.join('\n'), /invalid header value/);
      for (const where of [text, errored.join('\n')]) {
        for (const half of [FIRST, SECOND]) assert.ok(!where.includes(half), where);
      }
    });
  }
});
