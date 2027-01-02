// server.js — CommonJS, Cloud Run friendly
// ---------- App ----------
const express = require('express');
const { AsyncLocalStorage } = require('async_hooks');
const app = express();

// X-Relay-Origin says whose status a caller is reading: `discord` when Discord's
// status is passed through, `relay` otherwise. A Discord 401 (bad bot token) and
// a relay 401 (bad X-Relay-Auth) need opposite fixes.
const ORIGIN_HEADER = 'X-Relay-Origin';
function fromDiscord(res) {
  return res.set(ORIGIN_HEADER, 'discord');
}

// A caller may name itself (e.g. ATL1) so a failure in the log can be tied to a
// host; every fleet host authenticates with the same shared secret.
const SOURCE_LABEL = /^[A-Za-z0-9._-]{1,32}$/;
function requestSource(req) {
  const label = req.header('X-Relay-Source');
  const source = label === undefined ? '-' : (SOURCE_LABEL.test(label) ? label : 'invalid');
  const xff = (req.header('X-Forwarded-For') || '').replace(/[^0-9A-Fa-f:., ]/g, '').replace(/ /g, '').slice(0, 100) || '-';
  return `source=${source} xff=${xff}`;
}

// One RELAY_REQ line per request (outcome, duration, caller, source), plus a
// RELAY_REFUSED warning for each refusal the relay originates. Discord's own 4xx
// are logged by the route. Never logs a header value other than the source ones.
const RELAY_REFUSAL_STATUSES = new Set([400, 401, 403, 413, 415]);
const QUIET_PATHS = new Set(['/health', '/']);
app.use((req, res, next) => {
  const started = Date.now();
  res.set(ORIGIN_HEADER, 'relay');
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    res.locals.relayBody = body;
    return sendJson(body);
  };
  let gone = false;
  let logged = false;
  const logOutcome = () => {
    if (logged) return;
    logged = true;
    const status = res.statusCode;
    const origin = res.get(ORIGIN_HEADER);
    const caller = req.caller ? req.caller.id : '-';
    if (!(QUIET_PATHS.has(req.path) && status < 400)) {
      console.log(`[${ts()}] RELAY_REQ status=${status} ${req.method} path=${req.path} ms=${Date.now() - started} origin=${origin} caller=${caller} ${requestSource(req)}${gone ? ' caller_gone=true' : ''}`);
    }
    const b = res.locals.relayBody;
    if (origin !== 'relay' || !RELAY_REFUSAL_STATUSES.has(status) || !b || typeof b.error !== 'string') return;
    const field = typeof b.field === 'string' ? ` field=${b.field}` : '';
    const len = Number.isInteger(res.locals.refusedLength) ? ` len=${res.locals.refusedLength}` : '';
    console.warn(`[${ts()}] RELAY_REFUSED status=${status} ${req.method} path=${req.path} reason=${JSON.stringify(b.error)}${field}${len} caller=${caller}`);
  };
  // 'finish' never fires once the caller has hung up: log that at once as
  // RELAY_GONE, and the outcome when the route ends the answer.
  const end = res.end.bind(res);
  res.end = (...args) => {
    const out = end(...args);
    if (gone) logOutcome();
    return out;
  };
  res.on('finish', logOutcome);
  res.on('close', () => {
    if (logged) return;
    gone = true;
    if (res.writableEnded) return logOutcome();
    if (QUIET_PATHS.has(req.path)) return;
    console.log(`[${ts()}] RELAY_GONE ${req.method} path=${req.path} ms=${Date.now() - started} caller=${req.caller ? req.caller.id : '-'} ${requestSource(req)}`);
  });
  next();
});

// Parsed per route after requireAuth, so an unauthenticated caller cannot make
// the relay parse a body, and a parse failure is answered in JSON.
const parseJson = express.json();

// A caller says how long it will wait, so every wait and every Discord call ends
// while it is still there to read the answer. No header keeps the full windows,
// which the fire-and-forget fleet plugins rely on.
const RELAY_BUDGET_HEADER = 'X-Relay-Budget-Ms';
const requestBudget = new AsyncLocalStorage();
app.use((req, res, next) => {
  const raw = req.header(RELAY_BUDGET_HEADER);
  if (raw === undefined) return next();
  if (!/^\d{1,9}$/.test(raw.trim())) {
    // Answered by requireAuth, so only a caller with a valid secret hears about it.
    req.invalidBudget = true;
    return next();
  }
  const budgetMs = Math.min(Number(raw.trim()), RATE_LIMIT_DEADLINE_MS);
  return requestBudget.run({ deadlineAt: Date.now() + budgetMs, called: false }, next);
});

// ---------- Constants / ENV ----------
const DISCORD_API = 'https://discord.com/api/v10';

const DISCORD_BOT_TOKEN   = process.env.DISCORD_BOT_TOKEN || '';
const RELAY_SHARED_SECRET = process.env.RELAY_SHARED_SECRET || '';
// Rotation window only: accepted alongside the primary so the 24 fleet instances
// can migrate across a nightly. Unset it to close the window.
const RELAY_LEGACY_SECRET = process.env.RELAY_LEGACY_SECRET || '';
const PORT = process.env.PORT || 8080;

// DR5/DR4 — per-caller identity + ping-scoping. JSON array of
// { id, secret, mentions: [...] }. `mentions` is the set of role/user IDs
// that caller may pass in `allowed_mentions`; a caller not listed here (i.e.
// still authenticating via RELAY_SHARED_SECRET or RELAY_LEGACY_SECRET) is a
// "wildcard" caller and keeps today's unrestricted passthrough — that is the
// grandfather clause for crashreporter @everyone, perf-rollup/fleet-health
// role+user pings, none of which have been issued a key yet.
let RELAY_KEYS = [];
try {
  const raw = process.env.RELAY_KEYS_JSON || '';
  if (raw) {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      RELAY_KEYS = parsed.filter(k => {
        if (!k || typeof k.id !== 'string' || typeof k.secret !== 'string') return false;
        // typeof "" === 'string', so an empty secret passes a type check. A
        // request with no X-Relay-Auth header also reads as '', and
        // secretsMatch('', '') hashes two empty strings and compares equal --
        // so one typo'd entry here would authenticate every anonymous caller.
        // Drop it loudly; a silent drop hides the typo that caused it.
        if (k.secret.length === 0) {
          console.error(`${ts()} RELAY_KEYS_JSON entry id=${k.id} has an empty secret -- dropped`);
          return false;
        }
        return true;
      });
    } else {
      console.error(`${ts()} RELAY_KEYS_JSON is not an array, ignoring`);
    }
  }
} catch (e) {
  console.error(`${ts()} RELAY_KEYS_JSON invalid, ignoring: ${e.message}`);
}

// `mentions: null` marks a wildcard (unrestricted) caller.
const WILDCARD_SHARED_CALLER = Object.freeze({ id: 'legacy-shared', mentions: null });
const WILDCARD_LEGACY_CALLER = Object.freeze({ id: 'legacy-rotation', mentions: null });

const crypto = require('crypto');
const { inspect } = require('util');

// ---------- Utilities ----------
function ts() { return new Date().toISOString(); }

const { version: RELAY_VERSION } = require('./package.json');

function discordStyleUA() {
  return `DiscordBot (https://github.com/discord/discord-api-docs, v10) Relay/${RELAY_VERSION}`;
}

// fetch() quotes a header value it rejects, so a token with a line break in it
// would reach the log and the caller. The pieces cover a token split by wrapping.
const TOKEN_FORMS = [DISCORD_BOT_TOKEN.trim(), ...DISCORD_BOT_TOKEN.split(/[^\x21-\x7e]+/).filter((p) => p.length >= 8)]
  .filter(Boolean)
  .sort((a, b) => b.length - a.length);
function redactToken(text) {
  return TOKEN_FORMS.reduce((s, form) => s.split(form).join('[redacted]'), String(text));
}

// Shared headers for Discord API
const BASE_HEADERS = {
  Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
  'User-Agent': discordStyleUA(),
  'X-Track': 'discord-relay',
  'Content-Type': 'application/json',
};

// Timing-safe string compare: hash both sides so buffer lengths always
// match (timingSafeEqual throws on length mismatch, and length leaks).
function secretsMatch(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Per-caller-key auth first (DR5/DR4), then the two wildcard secrets. Fails
// closed when the primary secret is unset. During a rotation RELAY_LEGACY_SECRET
// is also accepted, and every legacy hit is logged -- that log going quiet is
// what makes the window closable. Without it, dropping the old secret is a
// guess about whether every caller has migrated. That log line's exact text
// (`AUTH_LEGACY_SECRET_USED path=...`) is unchanged here -- a separate,
// already-in-flight rotation is watching for it verbatim.
function requireAuth(req, res, next) {
  const accept = () => (req.invalidBudget
    ? res.status(400).json({ error: 'invalid_budget', field: RELAY_BUDGET_HEADER })
    : next());
  const hdr = req.header('X-Relay-Auth') || '';
  if (!RELAY_SHARED_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  // An absent header arrives here as ''. Every comparison below hashes both
  // sides, so '' matches any empty configured secret. Reject before comparing:
  // the absence of a credential is not a credential. This is what makes the
  // function fail closed regardless of what RELAY_KEYS_JSON contains.
  if (!hdr) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  for (const key of RELAY_KEYS) {
    if (!key.secret) continue;
    if (secretsMatch(hdr, key.secret)) {
      req.caller = { id: key.id, mentions: Array.isArray(key.mentions) ? key.mentions.map(String) : [] };
      return accept();
    }
  }
  if (secretsMatch(hdr, RELAY_SHARED_SECRET)) {
    req.caller = WILDCARD_SHARED_CALLER;
    return accept();
  }
  if (RELAY_LEGACY_SECRET && secretsMatch(hdr, RELAY_LEGACY_SECRET)) {
    req.caller = WILDCARD_LEGACY_CALLER;
    console.log(`[${ts()}] AUTH_LEGACY_SECRET_USED path=${req.path}`);
    return accept();
  }
  return res.status(401).json({ error: 'unauthorized' });
}

// DR5/DR4 — validate a caller-supplied `allowed_mentions` against that
// caller's scope. A wildcard caller (mentions === null) is unrestricted, which
// is what keeps crashreporter @everyone and the role/user pings working
// unchanged until those consumers are issued their own keys. A scoped caller
// may request only the role/user IDs on its own allowlist, and can never use
// `parse: ["everyone"|"roles"|"users"]` to sidestep that list.
function mentionsAllowed(caller, allowed_mentions) {
  // Unknown caller denies. Only reachable if a route forgets requireAuth --
  // defaulting to "allowed" would make that mistake silent.
  if (!caller) return false;
  if (caller.mentions === null) return true;
  if (!allowed_mentions || typeof allowed_mentions !== 'object') return true;
  // replied_user pings the author of the referenced message, who is never on
  // the caller's role/user allowlist -- so checking roles/users/parse alone
  // leaves a ping a scoped caller can always reach.
  if (allowed_mentions.replied_user === true) return false;
  const roles = Array.isArray(allowed_mentions.roles) ? allowed_mentions.roles : [];
  const users = Array.isArray(allowed_mentions.users) ? allowed_mentions.users : [];
  const parseAll = Array.isArray(allowed_mentions.parse) ? allowed_mentions.parse : [];
  if (parseAll.some(p => p === 'everyone' || p === 'roles' || p === 'users')) return false;
  return [...roles, ...users].every(id => caller.mentions.includes(String(id)));
}

// Per-request ceiling so a hung Discord response can't hold a Cloud Run request
// slot for the full 300s platform deadline. Above the Pawn callers' 5s curl
// timeout so a caller that already gave up doesn't leave a long-lived attempt.
const FETCH_TIMEOUT_MS = 10_000;

// A 429 is rejected before Discord processes the request, so it is always safe
// to resend; it is bounded by elapsed time rather than a count because one burst
// from the whole fleet can 429 the same channel several times in a row.
const RATE_LIMIT_DEADLINE_MS = 30_000;
const RATE_LIMIT_MAX_ATTEMPTS = 10;
const RATE_LIMIT_MIN_WAIT_MS = 50;

// Under a caller budget, no further Discord call starts with less time than this
// left: one that Discord accepts after the caller has gone is a message the
// caller will send again.
const MIN_SEND_MS = 1_500;

// kind: 'rate_limited' | 'upstream' (Discord 5xx, or a body that is not JSON) | 'timeout' | 'transport'
class DiscordError extends Error {
  constructor(kind, message, { status = null, retryAfterMs = null, isWrite = false, method = 'GET', notSent = false } = {}) {
    super(message);
    this.name = 'DiscordError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.isWrite = isWrite;
    this.method = method;
    this.notSent = notSent; // the relay never made the call
  }
}

function parseRetryAfterHeader(h) {
  if (!h) return null;
  const asSeconds = Number(h);
  if (Number.isFinite(asSeconds)) return Math.max(asSeconds * 1000, 0);
  const asDate = Date.parse(h);
  if (Number.isFinite(asDate)) return Math.max(asDate - Date.now(), 0);
  return null;
}

function parseRetryAfterBody(text) {
  try {
    const j = JSON.parse(text);
    const secs = Number(j && j.retry_after);
    return Number.isFinite(secs) ? Math.max(secs * 1000, 0) : null;
  } catch {
    return null;
  }
}

// Requests rate-limited on one channel would otherwise all resend in the same
// millisecond and most of them be rejected again.
function withJitter(ms) {
  return ms + Math.floor(Math.random() * Math.min(ms * 0.2, 1000));
}

// Rate-limit waits a shutdown can cut short. Cloud Run kills the container a few
// seconds after SIGTERM, which is shorter than the longest wait.
const pendingWaits = new Set();
let draining = false;

// Resolves true when the wait ran out, false when beginDrain() cut it short.
function waitForRetry(ms) {
  return new Promise((resolve) => {
    const wake = () => { clearTimeout(timer); pendingWaits.delete(wake); resolve(false); };
    const timer = setTimeout(() => { pendingWaits.delete(wake); resolve(true); }, ms);
    pendingWaits.add(wake);
  });
}

// Every rate-limited request still waiting answers 429 now, and new ones do not
// wait, so in-flight requests finish before the process is killed.
function beginDrain() {
  draining = true;
  for (const wake of [...pendingWaits]) wake();
}

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

// The body is read here, inside the retry policy, because the 10s timeout also
// covers it: a write whose 200 body stalls has still posted.
async function fetchWithRetries(url, options = {}, { retries = 2, backoffMs = 600, deadlineMs = RATE_LIMIT_DEADLINE_MS } = {}) {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const started = Date.now();

  // A 5xx or transport error on a non-idempotent write (POST/PATCH) may have
  // landed AFTER Discord already committed the message — resending would post a
  // duplicate. So writes never auto-retry those; only 429 retries on a write.
  const method = (options.method || 'GET').toUpperCase();
  const isWrite = method === 'POST' || method === 'PATCH';

  let failures = 0;      // 5xx / transport attempts, bounded by `retries`
  let rateLimited = 0;   // 429 attempts, bounded by the deadline
  let blind429s = 0;     // 429s that said nothing about when to retry
  let uncertain = false; // an earlier attempt failed after Discord may have acted on it

  const budget = requestBudget.getStore();
  const budgetLeft = () => (budget ? budget.deadlineAt - Date.now() : Infinity);

  const retryOrThrow = async (err) => {
    const waitMs = backoffMs * Math.pow(2, failures);
    if (isWrite || failures >= retries || waitMs + MIN_SEND_MS > budgetLeft()) throw err;
    uncertain = true;
    await sleep(waitMs);
    failures++;
  };
  const isTimeout = (e) => e && (e.name === 'TimeoutError' || e.name === 'AbortError');

  // The first call of a request may use whatever is left; a later one (the send
  // after /dm opens its channel, the next page or lookup) needs room to finish.
  if (budgetLeft() < (budget && budget.called ? MIN_SEND_MS : 1)) {
    throw new DiscordError('timeout', `${method} ${url}: not sent, caller budget used up`, { isWrite, method, notSent: true });
  }
  if (budget) budget.called = true;

  for (;;) {
    let resp;
    try {
      resp = await fetch(url, {
        ...options,
        signal: options.signal ?? AbortSignal.timeout(Math.max(1, Math.min(FETCH_TIMEOUT_MS, budgetLeft()))),
      });
    } catch (e) {
      // Don't resend a write on a transport error/timeout — it may have committed.
      await retryOrThrow(new DiscordError(isTimeout(e) ? 'timeout' : 'transport', `${method} ${url}: ${e && e.message}`, { isWrite, method }));
      continue;
    }

    if (resp.status === 429) {
      const body = await resp.text().catch(() => '');
      const retryAfterMs = parseRetryAfterHeader(resp.headers.get('retry-after')) ?? parseRetryAfterBody(body);
      if (retryAfterMs === null) blind429s++;
      const baseWaitMs = Math.max(retryAfterMs ?? backoffMs * Math.pow(2, rateLimited), RATE_LIMIT_MIN_WAIT_MS);
      const waitMs = withJitter(baseWaitMs);
      rateLimited++;
      const remaining = Math.min(deadlineMs - (Date.now() - started), budgetLeft() - MIN_SEND_MS);
      const giveUp = () => new DiscordError('rate_limited', `HTTP 429 ${url} body=${body.slice(0, 200)}`, {
        status: 429, retryAfterMs: retryAfterMs ?? baseWaitMs, isWrite, method,
      });
      // A 429 with no retry time is not Discord's per-route limit (an edge block
      // looks like this), and every resend into it counts against the bot.
      if (draining || blind429s > 1 || rateLimited >= RATE_LIMIT_MAX_ATTEMPTS || waitMs > remaining) {
        throw giveUp();
      }
      if (!await waitForRetry(waitMs)) throw giveUp();
      continue;
    }

    if (resp.status >= 500) {
      const body = await resp.text().catch(() => '');
      await retryOrThrow(new DiscordError('upstream', `HTTP ${resp.status} ${url} body=${body.slice(0, 200)}`, { status: resp.status, isWrite, method }));
      continue;
    }

    let text;
    try {
      text = await resp.text();
    } catch (e) {
      await retryOrThrow(new DiscordError(isTimeout(e) ? 'timeout' : 'transport',
        `${method} ${url}: HTTP ${resp.status} body unreadable: ${e && e.message}`, { status: resp.status, isWrite, method }));
      continue;
    }
    const out = new Response(NULL_BODY_STATUSES.has(resp.status) ? null : text, {
      status: resp.status, statusText: resp.statusText, headers: resp.headers,
    });
    out.retriedAfterUncertain = uncertain;
    return out;
  }
}

// A 2xx whose body is not JSON is Discord failing, not the relay.
async function readDiscordJson(r, what) {
  try {
    return await r.json();
  } catch (e) {
    throw new DiscordError('upstream', `${what}: HTTP ${r.status} body is not JSON`, { status: r.status });
  }
}

// Maps a failed relay call to a status the caller can act on: 429 (resend after
// retry_after), 502/504 (Discord failed; a write may already have posted, so do
// not blindly resend), 500 (the relay itself broke). `mayHavePosted` overrides
// the write rule when the route knows better.
function sendRelayError(res, route, e, extra = {}, { mayHavePosted } = {}) {
  console.error(`${ts()} ${route} relay error:`, redactToken(inspect(e)));
  if (e instanceof DiscordError) {
    if (e.kind === 'rate_limited') {
      const secs = (e.retryAfterMs ?? 1000) / 1000;
      res.set('Retry-After', String(Math.max(1, Math.ceil(secs))));
      return res.status(429).json({
        ...extra,
        error: 'rate_limited',
        retry_after: secs,
        ...(e.isWrite ? { may_have_posted: false } : {}),
      });
    }
    const timedOut = e.kind === 'timeout';
    const posted = mayHavePosted !== undefined ? { may_have_posted: mayHavePosted }
      : e.isWrite ? { may_have_posted: !e.notSent } : {};
    // A DELETE or PUT is resent after a 5xx, so whether it took effect is unknown.
    const unknown = (!e.notSent && (e.method === 'DELETE' || e.method === 'PUT')) ? { outcome_unknown: true } : {};
    return res.status(timedOut ? 504 : 502).json({
      ...extra,
      error: timedOut ? 'discord_timeout' : 'discord_unavailable',
      discord_status: e.status,
      ...posted,
      ...unknown,
      detail: redactToken(e.message),
    });
  }
  return res.status(500).json({ ...extra, error: 'relay_error', detail: redactToken(e) });
}

// Discord ids are snowflakes. Checking the shape keeps a caller-supplied `..`
// from walking the request up the Discord API path.
const SNOWFLAKE = /^\d{17,20}$/;
function isSnowflake(v) {
  return typeof v === 'string' && SNOWFLAKE.test(v);
}
// Returns the first field that is present but not a snowflake, as { field, value }.
function firstBadId(fields) {
  for (const [field, value] of Object.entries(fields)) {
    if (value !== undefined && !isSnowflake(value)) return { field, value };
  }
  return null;
}
// The log gets the rejected value's length, never the value.
function rejectBadId(res, { field, value }, extra = {}) {
  res.locals.refusedLength = String(value).length;
  return res.status(400).json({ ...extra, error: 'invalid_id', field });
}
function isDotSegment(v) {
  return /^\.+$/.test(String(v));
}

// Truncate to `max` chars without splitting a surrogate pair — a 4-byte emoji
// straddling the cut would otherwise become a lone surrogate and render as "�"
// once the body is UTF-8 encoded on the way to Discord.
function truncateSafe(s, max) {
  const str = String(s);
  if (str.length <= max) return str;
  const code = str.charCodeAt(max - 1);
  const end = (code >= 0xD800 && code <= 0xDBFF) ? max - 1 : max;
  return str.slice(0, end);
}

// ---------- Emoji helpers ----------
function buildEmojiPathSegment({ name, id }) {
  if (id && name) return `${name}:${id}`;
  if (name && !id) return name; // unicode or fallback
  if (id && !name) return id;   // try with id only
  return name || id || '';
}

// ---------- Discord lookups (channel, emojis, roles) ----------
async function getChannelInfo(channelId) {
  const url = `${DISCORD_API}/channels/${encodeURIComponent(channelId)}`;
  const r = await fetchWithRetries(url, { method: 'GET', headers: BASE_HEADERS }, { retries: 3, backoffMs: 600 });
  if (!r.ok) return { ok: false, status: r.status, info: null };
  return { ok: true, status: r.status, info: await readDiscordJson(r, 'GET channel') };
}

// --- tiny in-memory cache for guild emojis (TTL 60s) ---
const emojiCache = new Map(); // key: guildId, value: { data: Map, expires: number }

function getCachedEmojis(guildId) {
  const hit = emojiCache.get(guildId);
  if (hit && hit.expires > Date.now()) return hit.data;
  return null;
}
function setCachedEmojis(guildId, data) {
  emojiCache.set(guildId, { data, expires: Date.now() + 60_000 });
}


async function getGuildEmojiMap(guildId) {
  const cached = getCachedEmojis(guildId);
  if (cached) return cached;

  const url = `${DISCORD_API}/guilds/${encodeURIComponent(guildId)}/emojis`;
  const r = await fetchWithRetries(url, { method: 'GET', headers: BASE_HEADERS }, { retries: 3, backoffMs: 600 });
  if (!r.ok) return {};
  const arr = await readDiscordJson(r, 'GET guild emojis');
  const map = {};
  for (const e of arr) { map[e.id] = e.name; }

  setCachedEmojis(guildId, map);
  return map;
}


// [] for someone no longer in the guild; null when the lookup itself failed, so
// a caller never reads "could not check" as "has no roles".
async function getGuildMemberRoles(guildId, userId) {
  const url = `${DISCORD_API}/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`;
  const r = await fetchWithRetries(url, { method: 'GET', headers: BASE_HEADERS }, { retries: 2, backoffMs: 600 });
  if (r.status === 404) return [];
  if (!r.ok) return null;
  const j = await readDiscordJson(r, 'GET guild member');
  return Array.isArray(j && j.roles) ? j.roles : null;
}

// ---------- Routes ----------

// Health
app.get('/health', (_req, res) => {
  if (!DISCORD_BOT_TOKEN)   return res.status(500).json({ ok: false, error: 'Missing DISCORD_BOT_TOKEN' });
  if (!RELAY_SHARED_SECRET) return res.status(500).json({ ok: false, error: 'Missing RELAY_SHARED_SECRET' });
  res.json({ ok: true, time: ts() });
});

// Who am I
app.get('/whoami', requireAuth, async (_req, res) => {
  try {
    const url = `${DISCORD_API}/users/@me`;
    const r = await fetchWithRetries(url, { method: 'GET', headers: BASE_HEADERS }, { retries: 2, backoffMs: 600 });
    const text = await r.text();
    fromDiscord(res).status(r.status).type('application/json').send(text);
  } catch (e) {
    sendRelayError(res, 'GET /whoami', e);
  }
});

// List messages
app.get('/messages', requireAuth, async (req, res) => {
  try {
    const { channelId, after, around, limit } = req.query;
    if (!channelId) return res.status(400).json({ error: 'channelId required' });
    const bad = firstBadId({ channelId });
    if (bad) return rejectBadId(res, bad);
    // Paging cursors are any id-like number; callers page from `after=0`.
    for (const [field, v] of Object.entries({ after, around })) {
      if (v !== undefined && !/^\d{1,20}$/.test(String(v))) return rejectBadId(res, { field, value: v });
    }

    let query;
    if (around) query = `?around=${encodeURIComponent(around)}${limit ? `&limit=${encodeURIComponent(limit)}` : ''}`;
    else if (after) query = `?limit=${encodeURIComponent(limit || 100)}&after=${encodeURIComponent(after)}`;
    else query = `?limit=${encodeURIComponent(limit || 50)}`;

    const url = `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages${query}`;
    const r = await fetchWithRetries(url, { method: 'GET', headers: BASE_HEADERS }, { retries: 2, backoffMs: 600 });
    const text = await r.text();
    if (r.status !== 200) {
      console.error(`${ts()} GET /messages error`, { status: r.status, channelId, after, around, limit, body: text?.slice(0, 500) });
    }
    fromDiscord(res).status(r.status).type('application/json').send(text);
  } catch (e) {
    sendRelayError(res, 'GET /messages', e);
  }
});

// Exact message
app.get('/message/:channelId/:messageId', requireAuth, async (req, res) => {
  try {
    const { channelId, messageId } = req.params;
    if (!channelId || !messageId) return res.status(400).json({ error: 'channelId and messageId required' });
    const bad = firstBadId({ channelId, messageId });
    if (bad) return rejectBadId(res, bad);

    const url = `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`;
    const r = await fetchWithRetries(url, { method: 'GET', headers: BASE_HEADERS }, { retries: 2, backoffMs: 600 });
    const text = await r.text();
    if (r.status !== 200) {
      console.error(`${ts()} GET /message error`, { status: r.status, channelId, messageId, body: text?.slice(0, 500) });
    }
    fromDiscord(res).status(r.status).type('application/json').send(text);
  } catch (e) {
    sendRelayError(res, 'GET /message', e);
  }
});

// Channel info
app.get('/channel/:channelId', requireAuth, async (req, res) => {
  try {
    const { channelId } = req.params;
    if (!channelId) return res.status(400).json({ error: 'channelId required' });
    if (!isSnowflake(channelId)) return rejectBadId(res, { field: 'channelId', value: channelId });

    const url = `${DISCORD_API}/channels/${encodeURIComponent(channelId)}`;
    const r = await fetchWithRetries(url, { method: 'GET', headers: BASE_HEADERS }, { retries: 2, backoffMs: 600 });
    const text = await r.text();
    if (r.status !== 200) {
      console.error(`${ts()} GET /channel error`, { status: r.status, channelId, body: text?.slice(0, 500) });
    }
    fromDiscord(res).status(r.status).type('application/json').send(text);
  } catch (e) {
    sendRelayError(res, 'GET /channel', e);
  }
});

// List reactors (with role enrichment)
const REACTIONS_PAGE = 100;
const REACTIONS_MAX = 1000;
const ROLE_LOOKUP_CONCURRENCY = 5;

async function mapInBatches(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  }
  return out;
}

app.get('/reactions', requireAuth, async (req, res) => {
  try {
    const { channelId, messageId, emoji } = req.query;
    if (!channelId || !messageId || !emoji) {
      return res.status(400).json({ error: 'missing channelId/messageId/emoji' });
    }
    const bad = firstBadId({ channelId, messageId });
    if (bad) return rejectBadId(res, bad);
    if (isDotSegment(emoji)) return res.status(400).json({ error: 'invalid emoji' });

    // 1) Determine guild (if any)
    const ch = await getChannelInfo(channelId).catch(() => ({ ok: false }));
    const guildId = ch.ok && ch.info && ch.info.guild_id ? ch.info.guild_id : null;

    // 2) Build emoji segment
    let emojiName = null;
    let emojiId = null;
    const m = String(emoji).match(/^([^:]+):(\d+)$/);
    if (m) {
      emojiName = m[1];
      emojiId = m[2];
    } else if (/^\d+$/.test(String(emoji))) {
      emojiId = String(emoji);
      if (guildId) {
        const emap = await getGuildEmojiMap(guildId).catch(() => ({}));
        emojiName = emap[emojiId] || null;
      }
    } else {
      emojiName = String(emoji); // unicode or name
    }
    const emojiSeg = encodeURIComponent(buildEmojiPathSegment({ name: emojiName, id: emojiId }));

    // 3) Discord: list users who reacted, one page of 100 at a time
    const base = `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${emojiSeg}`;
    const users = [];
    let after = null;
    let truncated = false;
    for (;;) {
      const url = `${base}?limit=${REACTIONS_PAGE}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
      const r = await fetchWithRetries(url, { method: 'GET', headers: BASE_HEADERS }, { retries: 3, backoffMs: 600 });
      if (!r.ok) {
        const body = await r.text();
        return fromDiscord(res).status(r.status).send(body);
      }
      const page = await readDiscordJson(r, 'GET reactions');
      if (!Array.isArray(page) || page.length === 0) break;
      users.push(...page);
      if (page.length < REACTIONS_PAGE) break;
      if (users.length >= REACTIONS_MAX) { truncated = true; break; }
      after = page[page.length - 1].id;
    }
    if (truncated) {
      console.warn(`${ts()} GET /reactions stopped at ${users.length} reactors`, { channelId, messageId });
      res.set('X-Relay-Truncated', 'true');
    }

    // 4) Enrich with roles, a few lookups at a time
    const out = await mapInBatches(users, ROLE_LOOKUP_CONCURRENCY, async (u) => ({
      id: u.id,
      username: u.username,
      displayName: u.global_name || u.username,
      roles: !ch.ok ? null : guildId ? await getGuildMemberRoles(guildId, u.id).catch(() => null) : [],
    }));
    const unknown = out.filter((u) => u.roles === null).length;
    if (unknown) {
      console.warn(`${ts()} GET /reactions roles unknown for ${unknown} of ${out.length} reactors`, {
        channelId, messageId, channelLookup: ch.ok ? 'ok' : (ch.status || 'failed'),
      });
      res.set('X-Relay-Partial', 'true');
    }
    return res.json(out);
  } catch (e) {
    sendRelayError(res, 'GET /reactions', e);
  }
});

// Send a message (reply/plain)
// POST /reply
// Body: { channelId, content, embeds?, referenceMessageId?, allowed_mentions?, components? }
//
// allowed_mentions: optional override. Default behavior strips ALL mentions
// (parse: []) to prevent accidental pings. Pass an explicit
// allowed_mentions object (e.g. { roles: ["1002394466700767332"] }) to
// permit a specific subset.
//
// components: optional Discord interactive-component payload (action rows
// containing buttons / select menus). The relay only delivers it; clicks go to
// the bot token's own gateway connection, which the relay does not read.
app.post('/reply', requireAuth, parseJson, async (req, res) => {
  try {
    const { channelId, content, embeds, referenceMessageId, allowed_mentions, components } = req.body || {};
    if (!channelId) return res.status(400).json({ error: 'channelId required' });
    const bad = firstBadId({ channelId, referenceMessageId: referenceMessageId || undefined });
    if (bad) return rejectBadId(res, bad);
    if (content !== undefined && content !== null && typeof content !== 'string') {
      return res.status(400).json({ error: 'content must be a string' });
    }
    if (allowed_mentions && !mentionsAllowed(req.caller, allowed_mentions)) {
      return res.status(403).json({ error: 'mention_not_allowed', caller: req.caller && req.caller.id });
    }

    const url = `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages`;

    // Discord allows empty content if embeds exist.
    const body = {
      content: typeof content === 'string' ? truncateSafe(content, 1900) : '',
      ...(Array.isArray(embeds) && embeds.length ? { embeds } : {}),
      ...(Array.isArray(components) && components.length ? { components } : {}),
      ...(referenceMessageId
        ? { message_reference: { message_id: referenceMessageId, fail_if_not_exists: false } }
        : {}),
      // Default safe (strip mentions); allow explicit override from caller.
      allowed_mentions: (allowed_mentions && typeof allowed_mentions === 'object')
        ? allowed_mentions
        : { parse: [] },
    };

    const r = await fetchWithRetries(
      url,
      { method: 'POST', headers: BASE_HEADERS, body: JSON.stringify(body) },
      { retries: 2, backoffMs: 600 }
    );

    const text = await r.text();
    if (r.status >= 300) {
      console.error(`${ts()} POST /reply error`, {
        status: r.status,
        channelId,
        body: text?.slice(0, 500),
      });
    }
    fromDiscord(res).status(r.status).type('application/json').send(text);
  } catch (e) {
    sendRelayError(res, 'POST /reply', e);
  }
});

// Create a thread
// POST /thread
// Body: { channelId, name, messageId?, autoArchiveDuration? }
//
// With `messageId` the thread is started FROM that message
// (POST /channels/{c}/messages/{m}/threads); without it a public thread is
// started on the channel (POST /channels/{c}/threads, type 11). Either way
// the response is Discord's channel object, whose `id` is the thread id —
// and a thread is a channel, so the caller posts into it with POST /reply
// using that id as `channelId`, and reacts with POST /react the same way.
//
// `autoArchiveDuration` is minutes and must be one of Discord's four values
// (60, 1440, 4320, 10080); anything else is refused here rather than at
// Discord's edge, and omitting it leaves Discord's default (1440).
//
// Additive: no existing endpoint changes. First consumer is ktpleague.gg's
// mid-season roster window, which opens one vote thread per roster change
// that needs admin approval. Nothing here pings — mentions belong to the
// message posted afterwards, and go through /reply's allowed_mentions scoping.
const THREAD_ARCHIVE_MINUTES = new Set([60, 1440, 4320, 10080]);
const PUBLIC_THREAD = 11;

app.post('/thread', requireAuth, parseJson, async (req, res) => {
  try {
    const { channelId, name, messageId, autoArchiveDuration } = req.body || {};
    if (!channelId || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'channelId and name required' });
    }
    const bad = firstBadId({ channelId, messageId: messageId || undefined });
    if (bad) return rejectBadId(res, bad);
    if (autoArchiveDuration !== undefined && !THREAD_ARCHIVE_MINUTES.has(Number(autoArchiveDuration))) {
      return res.status(400).json({ error: 'autoArchiveDuration must be one of 60, 1440, 4320, 10080' });
    }

    const url = messageId
      ? `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/threads`
      : `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/threads`;

    // Discord caps a thread name at 100 characters and truncates silently;
    // cutting here keeps a surrogate pair whole.
    const body = {
      name: truncateSafe(name.trim(), 100),
      ...(autoArchiveDuration !== undefined ? { auto_archive_duration: Number(autoArchiveDuration) } : {}),
      ...(messageId ? {} : { type: PUBLIC_THREAD }),
    };

    const r = await fetchWithRetries(
      url,
      { method: 'POST', headers: BASE_HEADERS, body: JSON.stringify(body) },
      { retries: 2, backoffMs: 600 }
    );

    const text = await r.text();
    if (r.status >= 300) {
      console.error(`${ts()} POST /thread error`, {
        status: r.status,
        channelId,
        messageId: messageId || null,
        body: text?.slice(0, 500),
      });
    }
    fromDiscord(res).status(r.status).type('application/json').send(text);
  } catch (e) {
    sendRelayError(res, 'POST /thread', e);
  }
});

// Add reaction
app.post('/react', requireAuth, parseJson, async (req, res) => {
  try {
    const { channelId, messageId, emoji } = req.body || {};
    if (!channelId || !messageId || !emoji) {
      return res.status(400).json({ error: 'channelId, messageId and emoji are required' });
    }
    const bad = firstBadId({ channelId, messageId });
    if (bad) return rejectBadId(res, bad);
    if (isDotSegment(emoji)) return res.status(400).json({ error: 'invalid emoji' });
    const emojiParam = encodeURIComponent(String(emoji)); // unicode or "name:id"
    const url = `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${emojiParam}/@me`;
    const r = await fetchWithRetries(url, { method: 'PUT', headers: BASE_HEADERS }, { retries: 2, backoffMs: 600 });
    const text = await r.text();
    if (r.status !== 204) {
      console.error(`${ts()} POST /react error`, { status: r.status, channelId, messageId, emoji, body: text?.slice(0, 500) });
      return fromDiscord(res).status(r.status).type('application/json').send(text || '{}');
    }
    fromDiscord(res).status(204).send();
  } catch (e) {
    sendRelayError(res, 'POST /react', e);
  }
});

// Direct message
app.post('/dm', requireAuth, parseJson, async (req, res) => {
  try {
    const { userId, content } = req.body || {};
    if (!userId || typeof content !== 'string' || !content) {
      return res.status(400).json({ ok: false, error: 'userId and content required' });
    }
    if (!isSnowflake(userId)) return rejectBadId(res, { field: 'userId', value: userId }, { ok: false });

    // 1) Create or reuse DM channel. Nothing can have been sent if this fails.
    let chResp;
    try {
      chResp = await fetchWithRetries(
        `${DISCORD_API}/users/@me/channels`,
        { method: 'POST', headers: BASE_HEADERS, body: JSON.stringify({ recipient_id: String(userId) }) },
        { retries: 2, backoffMs: 600 }
      );
    } catch (e) {
      return sendRelayError(res, 'POST /dm', e, { ok: false, step: 'create_dm_channel' }, { mayHavePosted: false });
    }
    if (!chResp.ok) {
      const t = await chResp.text();
      return fromDiscord(res).status(chResp.status).json({ ok: false, step: 'create_dm_channel', body: t });
    }
    const dmChan = await chResp.json().catch(() => null);
    if (!dmChan || !dmChan.id) {
      return res.status(502).json({ ok: false, error: 'no dm channel id', step: 'create_dm_channel', may_have_posted: false });
    }

    // 2) Send the DM
    let msgResp;
    try {
      msgResp = await fetchWithRetries(
        `${DISCORD_API}/channels/${encodeURIComponent(dmChan.id)}/messages`,
        { method: 'POST', headers: BASE_HEADERS, body: JSON.stringify({ content: truncateSafe(content, 1900) }) },
        { retries: 2, backoffMs: 600 }
      );
    } catch (e) {
      return sendRelayError(res, 'POST /dm', e, { ok: false, step: 'send_dm' });
    }
    const msgText = await msgResp.text();
    if (!msgResp.ok) {
      return fromDiscord(res).status(msgResp.status).json({ ok: false, step: 'send_dm', body: msgText });
    }

    let message = {};
    try { message = JSON.parse(msgText); } catch {}
    return res.status(200).json({ ok: true, id: message.id || null, channelId: dmChan.id || null });
  } catch (e) {
    return sendRelayError(res, 'POST /dm', e, { ok: false });
  }
});

// POST /edit
// Body: { channelId, messageId, content?, embeds? }
app.post('/edit', requireAuth, parseJson, async (req, res) => {
  try {
    const { channelId, messageId, content, embeds, allowed_mentions } = req.body || {};
    if (!channelId || !messageId) {
      return res.status(400).json({ error: 'channelId and messageId required' });
    }
    const bad = firstBadId({ channelId, messageId });
    if (bad) return rejectBadId(res, bad);
    if (typeof content !== 'string' && !(Array.isArray(embeds) && embeds.length)) {
      return res.status(400).json({ error: 'nothing to edit (need content or embeds)' });
    }
    if (allowed_mentions && !mentionsAllowed(req.caller, allowed_mentions)) {
      return res.status(403).json({ error: 'mention_not_allowed', caller: req.caller && req.caller.id });
    }

    const url = `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`;

    // For PATCH, omit fields that aren’t changing. Default stays strip-all
    // (unchanged behavior); an explicit, scope-validated override opts in --
    // additive, so a caller that never sends allowed_mentions is unaffected.
    const body = {
      ...(typeof content === 'string' ? { content: truncateSafe(content, 1900) } : {}),
      ...(Array.isArray(embeds) && embeds.length ? { embeds } : {}),
      allowed_mentions: (allowed_mentions && typeof allowed_mentions === 'object')
        ? allowed_mentions
        : { parse: [] },
    };

    const r = await fetchWithRetries(
      url,
      { method: 'PATCH', headers: BASE_HEADERS, body: JSON.stringify(body) },
      { retries: 2, backoffMs: 600 }
    );

    const text = await r.text();
    if (r.status >= 300) {
      console.error(`${ts()} POST /edit error`, {
        status: r.status,
        channelId,
        messageId,
        body: text?.slice(0, 500),
      });
    }
    fromDiscord(res).status(r.status).type('application/json').send(text);
  } catch (e) {
    sendRelayError(res, 'POST /edit', e);
  }
});


// Delete message
app.delete('/delete/:channelId/:messageId', requireAuth, async (req, res) => {
  try {
    const { channelId, messageId } = req.params;
    if (!channelId || !messageId) return res.status(400).json({ error: 'channelId and messageId required' });
    const bad = firstBadId({ channelId, messageId });
    if (bad) return rejectBadId(res, bad);

    const url = `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`;
    const r = await fetchWithRetries(url, { method: 'DELETE', headers: BASE_HEADERS }, { retries: 2, backoffMs: 600 });
    const text = await r.text();
    // An earlier attempt failed after Discord may already have deleted it, and
    // gone is what the caller asked for.
    if (r.status === 404 && r.retriedAfterUncertain) {
      console.warn(`${ts()} DELETE /delete 404 after an uncertain attempt, answering 204`, { channelId, messageId });
      return res.status(204).send();
    }
    // Success is 204
    fromDiscord(res).status(r.status).type('application/json').send(text || '{}');
  } catch (e) {
    sendRelayError(res, 'DELETE /delete', e);
  }
});

// Root
app.get('/', (_req, res) => res.status(200).send(`relay ok @ ${ts()}`));

app.use((_req, res) => res.status(404).json({ error: 'not_found' }));

// Body-parser failures arrive here. Without this Express answers in HTML and
// logs a stack with no route or caller.
const BODY_ERRORS = {
  'entity.parse.failed': 'invalid_json',
  'entity.too.large': 'payload_too_large',
  'encoding.unsupported': 'unsupported_encoding',
  'charset.unsupported': 'unsupported_charset',
};
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const reason = err && BODY_ERRORS[err.type];
  if (reason) return res.status(err.status || 400).json({ error: reason });
  if (err && err.type && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: 'invalid_body' });
  }
  sendRelayError(res, `${req.method} ${req.path}`, err);
});

// Start (skipped when required as a module, e.g. by tests)
if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`${ts()} relay listening on :${PORT}`);
  });
  // As PID 1 node gets no default SIGTERM action, so Cloud Run would wait out
  // its grace period and SIGKILL; finish in-flight requests and exit instead.
  process.on('SIGTERM', () => {
    console.log(`${ts()} SIGTERM, draining`);
    beginDrain();
    server.close(() => process.exit(0));
  });
}

module.exports = { app, requireAuth, secretsMatch, mentionsAllowed, fetchWithRetries, DiscordError, isSnowflake, beginDrain };