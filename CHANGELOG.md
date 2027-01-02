# Changelog

All notable changes to KTP Discord Relay will be documented in this file.

## [1.5.1] - not deployed yet

### Fixed
- **A request whose caller hung up is logged.** The log line was written only when the
  answer was delivered, so a post that outlived its caller's timeout left no trace.
  `RELAY_GONE` is now logged when the caller leaves, and `RELAY_REQ` with
  `caller_gone=true` when the outcome is known. Other `RELAY_REQ` lines are unchanged.
- **A malformed bot token no longer appears in errors.** With a line break inside it,
  `fetch` quoted the whole header value, and the relay logged that and returned it to
  the caller in `detail`. The token is replaced by `[redacted]` in both.

### Changed
- Dependencies updated within their current major versions to clear the open
  advisories (`npm audit fix`; only `package-lock.json` moved).

### Docs
- README: `/dm` adds `ok: false` only to answers it makes itself, not to a `401`, an
  `invalid_budget` or an unreadable body.

## [1.5.0] - 2026-12-28

Deployed 2026-12-28 as Cloud Run revision `discord-relay-00044-kdh`, built from
`aa3f16b`. The previous revision, `00043-x8x`, is the rollback target.

### Fixed
- **`X-Relay-Budget-Ms` now bounds the Discord call, not only the wait before it.**
  A `429` wait could fit the budget and the resend then run past it: the caller
  timed out, the relay posted anyway, and the caller's retry posted a second copy.
  Each call now ends when the budget does (`504`, `may_have_posted: true`), and
  after the first call the relay starts another only with at least 1.5s left.
- **`/dm` does not send when opening the channel used up the budget**, and says so:
  `504` with `step: 'send_dm'` and `may_have_posted: false`.
- **Reads, `DELETE` and `PUT` respect the budget too.** They kept their full retry
  ladder, so one read could hold a request for most of a minute. `/reactions`
  stops looking up roles when time is short and sets `X-Relay-Partial: true`.
- **A bad `X-Relay-Budget-Ms` without a valid secret is `401`, not `400`**, and
  `/health` and `/` ignore the header.

### Changed
- A budget under 1.5s never resends after a `429`, and a budget of `0` sends
  nothing (`504`, `may_have_posted: false`). Requests without the header behave
  as before.
- An unknown path answers `404 {error: 'not_found'}` in JSON; it was an HTML page.
- The `AUTH_OK` log line is gone: `RELAY_REQ` carries the same caller and path plus
  the outcome. `AUTH_LEGACY_SECRET_USED` is unchanged.

### Tests
- `test/slow-discord.test.js` runs the relay against a local server that is slow,
  rate limiting, or fails after posting, and checks both the answer and whether
  anything was posted.

## [1.4.0] - 2026-12-05

Deployed 2026-12-05 as Cloud Run revision `discord-relay-00043-x8x`, built from
`9279406`. The previous revision, `00042-j7z`, is the rollback target.

### Added
- **`X-Relay-Budget-Ms`: a caller can say how long it will wait.** When Discord
  rate-limits a request and the next wait would pass that budget, the relay
  answers `429` with `Retry-After` at once instead of holding the request for up
  to 30s. A caller that retries used to time out while the relay was still
  waiting, the relay then posted anyway, and the caller's resend posted a
  second copy. The default (no header) is unchanged, so the fleet plugins keep
  the long hold.
- **The relay logs the requests it refuses.** Every `400`, `401` and `403` it
  originates writes one `RELAY_REFUSED` line with status, method, path, reason,
  field and caller id. A wrong channel id or a stale secret on one host
  previously left no trace except `AUTH_OK` (or nothing, for a `401`).
- **One `RELAY_REQ` line per request** with status, method, path, duration,
  origin, caller id, and the sender's `X-Relay-Source` label and
  `X-Forwarded-For`. `RELAY_REFUSED` also gives the length of a rejected id
  (never the id) and now covers `413` and `415`.
- **`X-Relay-Origin: relay | discord` on every response**, so a Discord `401`
  (bad bot token) can be told from a relay `401` (bad `X-Relay-Auth`).
- **Optional `X-Relay-Source` request header** naming the sender, for the log.

### Changed
- **The JSON body is parsed after `X-Relay-Auth` is checked, and a bad body is
  answered in JSON.** Malformed JSON is `400 {error: 'invalid_json'}` and a body
  over 100 KB is `413 {error: 'payload_too_large'}`; both were an HTML page with
  a stack trace in the log. An unauthenticated request with a bad body now gets
  `401` instead of `400`.

### Documentation
- **The README error table lists every answer the relay produces itself**, split
  into refusals (immediate) and Discord failures, with when each one arrives, so a
  caller can see which rows its own timeout lets it receive.

### Fixed
- **A write whose Discord body stalls after the headers is `504` with
  `may_have_posted: true` and `discord_status: 200`, not `500 relay_error`.** The
  body is now read inside the retry policy. A caller that resent on `500` could
  post twice, because Discord had already accepted the message. A `200` whose
  body the relay has to parse and cannot is `502 discord_unavailable`.
- **A `DELETE` resent after a Discord 5xx or timeout that then finds nothing
  answers `204`**, not `404`: the first attempt may have deleted it. A `DELETE`
  or `PUT` that ends in `502`/`504` carries `outcome_unknown: true`.
- **`GET /reactions` no longer reports a failed role lookup as "no roles".** A
  reactor whose roles could not be read has `roles: null`, the response carries
  `X-Relay-Partial: true`, and the relay logs it. Someone who has left the guild
  still gets `roles: []`.
- **`/dm` tells the two steps apart.** A failure opening the DM channel is
  `may_have_posted: false` with `step: 'create_dm_channel'` (no message can have
  been sent); a failure sending it carries `step: 'send_dm'`.
- **A `429` with no retry time is resent once, not six times**, and every wait
  after a `429` has a little random jitter so requests rate-limited together do
  not all resend in the same millisecond.
- **On `SIGTERM`, requests waiting out a `429` answer `429` with `Retry-After`
  at once** instead of being killed mid-wait with no response when Cloud Run's
  grace period runs out.

## [1.3.0] - 2026-12-02

Deployed 2026-12-02 as Cloud Run revision `discord-relay-00042-j7z`, built from a
clean detached worktree at `b7a147c`. The previous revision, `00041-qll`, is the
rollback target.

### Fixed
- **A Discord `429` is resent until a 30s window closes, not twice.** A burst from
  the whole fleet to one channel could 429 the same request three times, and the
  message was then lost as a `500`. A `429` is rejected before Discord processes
  it, so it is safe to resend on every method; the wait honours `Retry-After`
  (header, or `retry_after` in the body). When the next wait would run past the
  window the caller gets **`429`** with `retry_after` and a `Retry-After` header,
  instead of `500`.
- **A Discord 5xx or timeout comes back as `502` or `504`, not `500`.** The body
  carries `discord_status` and, on a write, `may_have_posted: true`, so a caller
  can tell "Discord may already have posted this" from a relay fault. Writes are
  still never resent on a 5xx or timeout. `500 relay_error` now means the relay
  itself failed.
- **`GET /reactions` pages past 100 reactors** (up to 1,000, with
  `X-Relay-Truncated: true` when it stops there), and looks up roles five at a
  time instead of one after another.
- **Ids are checked before they reach the Discord URL.** Every channel, message,
  user and reference id must be a 17–20 digit string; anything else is `400
  {error: 'invalid_id', field}` and nothing is sent. A `..` could otherwise move
  the request up the Discord API path. `content` on `/reply` and `/dm` must be a
  string, and an emoji of only dots is refused.
- The server handles `SIGTERM` and drains instead of waiting to be killed.

### Changed
- The outbound User-Agent reads the version from `package.json`.
- The image runs as the `node` user and starts `node server.js` directly.
  `.dockerignore` now leaves out `.env*`, `.claude/`, `.github/` and `test/`, and a
  new `.gcloudignore` keeps the same out of the upload.
- Deploy instructions (README, `CLAUDE.md`, `relay-dev` skill) now deploy from a
  clean detached worktree at `origin/main`, never from a working checkout.

### Documentation
- README: an error-response table; the retry bullet describes the 30s window;
  "scales to zero" corrected (the service runs with `--min-instances=1`).
- `CLAUDE.md`: the endpoint table lists every route.

### Tests
- `test/discord-errors.test.js`: 429-then-200, 429 past the window, 500 on a POST
  sent exactly once, a POST timeout, 500 on a GET retried, id and content
  validation, and `/reactions` paging, all against a stubbed `fetch`.

## [1.2.0] - UNRELEASED (very probably serving since revision `discord-relay-00040`)

> Revision `00040` (2026-09-04) was a code deploy, and the last `server.js`
> change before it is `89a4f5f` (2026-09-03, `POST /thread`), so 00040 very
> probably carries this release. Nothing yet ties the image digest to a commit,
> so the date stays open until someone checks it. Revision `00041-qll`
> (2026-09-29) is config-only: `--min-instances=1` on the 00040 image.

### Added
- **DR5/DR4 — per-caller identity + ping-scoping.** `RELAY_KEYS_JSON` (JSON
  array of `{id, secret, mentions:[...]}`) replaces the single shared secret
  with per-caller keys: `requireAuth` timing-safe-matches against every
  configured key and sets `req.caller`, `POST /reply` and `POST /edit` reject
  an `allowed_mentions` naming a role/user ID outside that caller's list
  (403, before the request reaches Discord) — including an attempt to
  sidestep the list via `parse:["everyone"|"roles"|"users"]`. Every
  authenticated request now logs `caller.id`.
  ⛔ **Dual-mode rollout, nothing migrated yet.** A caller still
  authenticating via `RELAY_SHARED_SECRET` or `RELAY_LEGACY_SECRET` is a
  "wildcard" caller (`mentions: null`) with the prior unrestricted
  passthrough — this grandfathers crashreporter `@everyone`, perf-rollup and
  fleet-health role/user pings, and AdminBot exactly as before. No consumer
  config changed in this release; issuing individual keys and threading them
  through each consumer is follow-up work. Revoking a caller is dropping its
  `RELAY_KEYS_JSON` entry and redeploying.
  ⚠️ `RELAY_LEGACY_SECRET`'s existing `AUTH_LEGACY_SECRET_USED` log line is
  byte-for-byte unchanged — a separate, already-in-flight secret rotation
  (deferred to 2026-08-28) watches that text verbatim.
  `POST /edit` gained an optional `allowed_mentions` field (previously always
  hardcoded to strip); omitting it keeps today's behavior.
- `test/auth.test.js` — `node:test` coverage for the above (11 cases): auth
  still 401s with no/wrong header, a scoped caller's in-scope mention reaches
  Discord, an out-of-scope role/`parse:["everyone"]` 403s and never reaches
  Discord (checked on both `/reply` and `/edit`), and both wildcard callers
  keep unrestricted passthrough. `global.fetch` is stubbed so the suite makes
  no live Discord call. `npm test` runs it; wired into `Tier 1 Build` CI.
- **`POST /thread` — create a thread.** `{ channelId, name, messageId?,
  autoArchiveDuration? }`. With `messageId` the thread starts from that message
  (`/channels/{c}/messages/{m}/threads`); without it a public thread (type 11)
  starts on the channel (`/channels/{c}/threads`). Discord's channel object is
  returned as-is, so the caller reads the thread id from `id` and then uses the
  existing `POST /reply` / `POST /react` with that id as `channelId` — a thread
  is a channel, and no second message or reaction route was needed. The name is
  cut at Discord's 100-character cap without splitting a surrogate pair;
  `autoArchiveDuration` is validated against Discord's four values (60, 1440,
  4320, 10080) here rather than at the edge. Nothing here pings: mentions belong
  to the message posted into the thread afterwards, which goes through `/reply`'s
  per-caller `allowed_mentions` scoping unchanged. Additive — no existing
  endpoint, field, or auth behaviour changes. First consumer: ktpleague.gg's
  mid-season roster window, one vote thread per roster change that needs admin
  approval (`searse/keep-the-prac`, feat/mid-season-roster-window).
  `test/thread.test.js` covers auth, both Discord routes, the 400s, and the
  100-char cut with a stubbed `fetch`.

## 1.1.1 redeploys - 2026-08-17 (`discord-relay-00037-6wd`) and 2026-08-19 (`discord-relay-00038-scw`)

> No version of their own: `package.json` still said `1.1.1` in both.

> **DEPLOYED 2026-08-19 — Cloud Run revision `discord-relay-00038-scw`, 100% of traffic**
> (re-verified serving 100% as `latestReadyRevision` on 2026-08-29 via
> `gcloud run services describe`). This revision carries the dual-accept rotation
> window below. Rollback is a traffic split back to `discord-relay-00037-6wd` —
> but note that rolling back also rolls back dual-accept: callers still on the
> legacy secret would 401, which is the exact outage the window exists to prevent.

### Added
- **`RELAY_LEGACY_SECRET` — a second accepted secret for the length of a rotation
  window.** When set, `requireAuth` accepts it alongside `RELAY_SHARED_SECRET`
  (both compared timing-safe) and logs `AUTH_LEGACY_SECRET_USED path=…` on every
  legacy hit — that log going quiet is what makes the window closable; without it,
  dropping the old secret is a guess about whether every caller has migrated.
  When unset, behaviour is exactly as before, and with `RELAY_SHARED_SECRET`
  unset every authenticated endpoint still 401s regardless of the legacy value.
  Exists because the 24 fleet instances re-read their relay secret only on the
  nightly restart, so a hard cutover would strand every caller for up to a day.

> **DEPLOYED 2026-08-17 — Cloud Run revision `discord-relay-00037-6wd`, 100% of traffic.**
> Rollback is a traffic split back to `discord-relay-00036-vrl` (seconds, no rebuild):
> `gcloud run services update-traffic discord-relay --to-revisions discord-relay-00036-vrl=100 --region us-central1 --project ktp-score-bot`.
>
> The deploy is lockfile-only: `server.js` hashes to the same blob on both revisions,
> re-derived from each revision's own Cloud Build source zip rather than from a tag.
> `00036-vrl`'s zip carried `package-lock.json` with `path-to-regexp` 0.1.12 / `qs` 6.13.0 /
> `body-parser` 1.20.3 / `express` 4.21.2 and audited 4 production advisories; `00037-6wd`'s
> carries 0.1.13 / 6.15.3 / 1.20.6 / 4.22.2 and audits 0, with and without `--omit=dev`.
>
> `allowed_mentions` re-verified live afterwards by **difference**, gated on Discord's
> returned message object rather than the relay's own 200: the same content sent with
> `parse: []` came back with an empty `mentions` array and with `parse: ["users"]` came back
> with the mention present. A relay that dropped the field would answer identically to both,
> which a single success status cannot distinguish. Both probe messages were deleted.

### Security
- **Dependency refresh — the four production advisories are real, not the
  dev-only tree they were assumed to be.** `npm audit --omit=dev` (Node 24.19.0)
  reported 4 (2 high, 2 moderate) against the *shipping* dependency set, plus 3
  more in the `nodemon` tree that `npm ci --omit=dev` never installs. The
  lockfile pins that were patched at the last review had since been overtaken by
  newly published advisories: `path-to-regexp` 0.1.12 → **0.1.13**
  (GHSA-37ch-88jc-xwx2, ReDoS), `qs` 6.13.0 → **6.15.3** (GHSA-w7fw-mjwx-w883,
  GHSA-6rw7-vpxm-498p, GHSA-q8mj-m7cp-5q26), `body-parser` 1.20.3 → **1.20.6**
  (GHSA-v422-hmwv-36x6, size limit silently disabled on an invalid `limit`), and
  `express` 4.21.2 → **4.22.2**, which carries them. All resolved inside the
  existing `^4.19.2` range, so `package.json` is unchanged and only the lockfile
  moved; `npm audit` now reports 0 with and without `--omit=dev`. Server smoke
  re-run on the new tree: `/` 200, `/health` 200, `/whoami` unauthenticated 401,
  wrong secret 401, `/reactions` missing-params 400, unknown route 404.
  ⚠️ A patched pin is a snapshot, not a state — re-run the audit rather than
  reading the version list here.

### Documentation
- README `/reply` row and Key Design Decisions now cover both load-bearing
  passthroughs: `allowed_mentions` (scoped — only `POST /reply` honors a caller
  override; `/edit` always strips, `/dm` sends none) and `components` (the
  KTPAdminBot Acknowledge button). Documenting only one of the two invited the
  next refactor to strip the other.
- README retry bullet brought up to 1.1.1: `429` retries on every method, a 5xx
  or transport error on a write is terminal, and each outbound request carries a
  10s timeout.
- Outbound User-Agent version stamp bumped to match `package.json` (was `1.1.0`).
- `engines.node` floor raised to `>=22` to match the Dockerfile, which moved off
  Node 20 in 1.1.0 because it reached end-of-life 2026-04-30.
- `relay-dev` skill: unauthenticated-endpoint rule corrected to `/health` **and**
  `/` — the README was already right.

## [1.1.1] - 2026-07-18 (DEPLOYED 2026-08-09, Cloud Run revision `discord-relay-00036-vrl`)

> ⚠️ **The "staged, not deployed" tag sat here for three weeks and was probably already wrong.**
> Revision **`00035-xlg`** was deployed **2026-07-19**, the day after this code landed (`1b3f9c8`,
> 07-18), so 1.1.1 was most likely already serving — while this changelog and the root
> `CLAUDE.md` row both still pinned `00034-r54`. Redeployed 2026-08-09 to remove the doubt
> rather than reason about it; `00036-vrl` is certain. **Verify a relay deploy by revision id,
> not by a changelog tag.**
>
> Post-deploy checks, all four green: `/health` 200 · no `X-Relay-Auth` → 401 · authenticated
> `/whoami` → 200 "KTP Score Bot" · removed debug endpoint → 404.

`fetchWithRetries` hardening. No endpoint, auth, or response-shape changes — the
`allowed_mentions` and `components` passthroughs are untouched.

### Fixed
- **Duplicate messages on a 5xx-after-commit (DR-01).** `fetchWithRetries` retried
  any `429 || status >= 500` regardless of HTTP method, so a POST/PATCH that
  Discord committed but then answered with a 502/503 (a known behavior for write
  APIs behind an edge proxy under load) was resent with an identical body —
  posting a duplicate embed or DM. Retries on a 5xx are now gated to idempotent
  methods; a 5xx on a non-idempotent write (`POST`/`PATCH`) is terminal and
  surfaced, never resent. `429` stays retryable for every method (Discord rejects
  it before processing the write, so there is nothing to duplicate). The same
  duplicate-avoidance now covers the transport-error/timeout path: a write is not
  resent on a `fetch` rejection either, since it may have committed.

### Added
- **Per-request timeout (DR-02).** Every outbound `fetch` now carries a 10s
  `AbortSignal.timeout` (was unbounded up to Cloud Run's 300s request deadline),
  so a hung Discord response can't tie up a request slot during match-time
  traffic bursts. Above the Pawn callers' 5s curl timeout; a caller-supplied
  `signal` is respected if present. A timeout falls into the existing retry/catch
  path (and, per DR-01, is not resent for writes).

### Fixed (continued)
- **Surrogate-safe content truncation (DR-03, cosmetic).** The 1900-char content cap on
  `/reply`, `/dm`, and `/edit` used a plain UTF-16 `.slice()`, which could split a
  4-byte emoji straddling the boundary into a lone surrogate that renders as "�".
  A shared `truncateSafe()` helper now drops a dangling high surrogate at the cut.

## [1.1.0] - 2026-07-06 (Cloud Run revision `discord-relay-00034-r54`)

### Retroactive documentation (shipped earlier without a version bump)

Two behavior changes went live on `main` after 1.0.1 with no version bump or
changelog entry; they are documented here for the record:

- **`allowed_mentions` passthrough on `POST /reply`** (commit 850b178) - Callers
  may pass an explicit `allowed_mentions` object to permit specific mentions;
  the default is still `{ parse: [] }` (strip everything). Used by the
  KTPAntiCheat verdict embeds, crashreporter (`parse: ["everyone"]`),
  perf-rollup (role pings), and fleet-health (user pings).
- **`components` passthrough on `POST /reply`** (commit 562c721) - Callers may
  pass Discord interactive components (action rows with buttons/selects). Used
  by the KTPAntiCheat verdict embeds for the Acknowledge button; KTPAdminBot
  handles the resulting interactions on its gateway.

### Changed
- **Node 22 base image** - `node:20-alpine` → `node:22-alpine` (Node 20 reached
  end-of-life 2026-04-30)
- **Timing-safe auth comparison** - the `X-Relay-Auth` check now uses
  `crypto.timingSafeEqual` over SHA-256 digests instead of `!==`; still fails
  closed when `RELAY_SHARED_SECRET` is unset
- **`POST /dm` content cap** - DM content is now truncated to 1900 chars,
  matching `/reply` and `/edit`

### Removed
- **Dead OAuth Twitch-link flow** - `GET /oauth/discord/login` and
  `GET /oauth/discord/callback` deleted. The callback posted to a literal
  placeholder Apps Script URL, rendered a false success page, and leaked a
  shared secret in a query string; nothing consumed it. The `jsonwebtoken`
  dependency (OAuth state signing) is dropped with it, along with the
  `OAUTH_JWT_SECRET` / `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` /
  `DISCORD_REDIRECT_URI` / `WM_WEBAPP_SHARED_SECRET` env vars.
- **Unauthenticated debug endpoints** - `GET /whoami-public` and
  `GET /httpcheck` removed. `GET /health` and `GET /` remain.

### Fixed
- `/react` error logs were labeled `PUT /react`; the route is a POST
- Renamed a local `qs` variable in `GET /messages` that shadowed the
  (now removed) `querystring` import

---

## [1.0.1] - 2025-12-21

### Fixed
- **Critical: fetchWithRetries() calls** - Fixed incorrect argument format causing 500 errors
  - Changed from `fetchWithRetries(url, options, 2, 'postMessage')`
  - To `fetchWithRetries(url, options, { retries: 2, backoffMs: 600 })`
  - Affected endpoints: `/reply`, `/dm` (2 calls), `/edit`
  - Root cause: Function signature mismatch caused retry logic to fail

### Changed
- **POST /dm response** - Now includes `channelId` in the response JSON for DM channel tracking

---

## [1.0.0] - 2025-10-14

### Added
- Initial release
- Express.js HTTP relay server for Discord API V10
- Shared secret authentication via `X-Relay-Auth` header
- Automatic retry logic with exponential backoff
- Discord rate limit handling with `Retry-After` support
- In-memory emoji cache (60-second TTL)

### Endpoints

**Health & Diagnostics:**
- `GET /health` - Health check with environment validation
- `GET /whoami` - Bot identity (authenticated)
- `GET /whoami-public` - Bot identity (public)
- `GET /httpcheck` - Discord gateway connectivity test

**Messages:**
- `GET /messages` - List channel messages (with pagination)
- `GET /message/:channelId/:messageId` - Get specific message
- `POST /reply` - Send message to channel (supports embeds, replies)
- `POST /edit` - Edit existing message
- `DELETE /delete/:channelId/:messageId` - Delete message

**Channels:**
- `GET /channel/:channelId` - Get channel information

**Reactions:**
- `GET /reactions` - List users who reacted (with role enrichment)
- `POST /react` - Add reaction to message

**Direct Messages:**
- `POST /dm` - Send direct message to user

**OAuth (Optional):**
- `GET /oauth/discord/login` - Initiate Discord OAuth flow
- `GET /oauth/discord/callback` - OAuth callback handler

### Infrastructure
- Docker support via Dockerfile
- Google Cloud Run deployment ready
- Node.js 20+ required
- Stateless, scales-to-zero design

### Security
- Simple shared-secret authentication
- No data persistence or caching (except emoji cache)
- Transparent request forwarding
- Allowed mentions disabled by default (prevents accidental pings)
