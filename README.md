# KTP Discord Relay

HTTP relay service for KTP competitive infrastructure to Discord API. Version history: [CHANGELOG.md](CHANGELOG.md).

A Node.js/Express HTTP relay that forwards requests from KTP services to the Discord API V10. Stateless proxy deployed on Google Cloud Run that handles authentication, retry logic, and rate limiting.

Part of the [KTP Competitive Infrastructure](https://github.com/afraznein).

> 1.5.0 is deployed (Cloud Run revision `00044-kdh`, 2026-12-28). [CHANGELOG.md](CHANGELOG.md)
> records which commit each revision was built from, and what `main` has that is not deployed yet (1.5.1).

---

## Purpose

Enables KTP game server plugins and backend services to communicate with Discord:

- **KTPMatchHandler** - Match start/end, pause events, player disconnect alerts
- **KTPCvarChecker** - Cvar violation alerts
- **KTPFileChecker** - File consistency alerts
- **KTPAdminAudit** - Admin action logging
- **KTPHLTVRecorder** - HLTV restart notices
- **KTPAntiCheat API** - ops alerts (per-session verdict embeds go through KTPAdminBot's own gateway, not the relay)
- **KTPFileDistributor**, **KTPProfileAggregator** and the KTPInfrastructure monitors (crash reporter, perf rollup, fleet health) - distribution results and ops alerts
- **ktpleague.gg** - league notices, direct messages and roster approval threads (`/reply`, `/dm`, `/thread`; sends `X-Relay-Budget-Ms`)
- **lan-web** - LAN staff alerts (`/reply`)
- **KTP Score Parser** (Apps Script) - Match statistics
- **KTPScoreBot-WeeklyMatches** (Apps Script) - Weekly recaps and leaderboards

The relay handles Discord API authentication, rate limiting, and retries. All business logic lives in the client applications.

---

## Architecture

```
KTP Game Servers / Apps Script
         | HTTPS + X-Relay-Auth
         v
KTP Discord Relay (Cloud Run)
  - Auth validation
  - Request forwarding
  - Retry with backoff
  - Rate limit handling
         | Bot Token
         v
Discord API V10
```

---

## API Endpoints

All authenticated endpoints require `X-Relay-Auth` header.

**Optional `X-Relay-Source`** (1–32 letters, digits, `.`, `_` or `-`, e.g. `ATL1`): names the sender in the relay's log. Every fleet host authenticates with the same secret, so without it a failed post in the log cannot be tied to a host. Anything outside that character set is logged as `source=invalid`.

**Every response carries `X-Relay-Origin`**: `discord` when the status (and body) came from Discord, `relay` when the relay produced the answer itself. A `401` with `X-Relay-Origin: discord` means the bot token is bad; with `relay` it means your `X-Relay-Auth` is wrong. A response with no such header did not come from the relay at all (for example a Cloud Run platform error).

**Optional `X-Relay-Budget-Ms`** (whole milliseconds, capped at 30000): how long the caller will wait for an answer. The budget counts from when the relay received the request and covers everything the relay does for it: each Discord call is cut off when the budget ends, and after the first call the relay starts another (a resend, the next page or lookup, the send after `/dm` opens its channel) only while at least 1.5s are left. A `429` whose wait does not leave that much is answered `429` with `Retry-After` straight away; with a budget under 1.5s nothing is ever resent. Set it a clear margin below your own HTTP timeout (2s is a good start), because the answer still has to travel back to you. Without the header the relay holds a rate-limited request for up to 30s, which suits fire-and-forget callers such as the fleet plugins. A value that is not a whole number is refused with `400 {error: 'invalid_budget'}`. A caller that retries should send it: otherwise it can time out while the relay is still working, and the relay then posts the message after the caller has already decided to resend.

### Health & Diagnostics

| Endpoint | Auth | Description |
|----------|------|-------------|
| `GET /health` | No | Health check + env validation |
| `GET /` | No | Root liveness |
| `GET /whoami` | Yes | Bot identity |

### Messages

| Endpoint | Auth | Description |
|----------|------|-------------|
| `POST /reply` | Yes | Send message to channel (supports embeds, replies, `allowed_mentions`, `components`) |
| `GET /messages` | Yes | List channel messages (paginated) |
| `GET /message/:channelId/:messageId` | Yes | Get specific message |
| `POST /edit` | Yes | Edit existing message (optional scoped `allowed_mentions`) |
| `DELETE /delete/:channelId/:messageId` | Yes | Delete message |
| `POST /dm` | Yes | Send direct message to user |
| `POST /thread` | Yes | Create a thread on a channel (`{ channelId, name, messageId?, autoArchiveDuration? }`). With `messageId` the thread starts from that message; without it a public thread starts on the channel. Returns Discord's channel object — its `id` is the thread id, which `POST /reply` and `POST /react` then accept as `channelId`. Never pings by itself. |

### Reactions & Channels

| Endpoint | Auth | Description |
|----------|------|-------------|
| `POST /react` | Yes | Add reaction to message |
| `GET /reactions` | Yes | List reactors with role enrichment |
| `GET /channel/:channelId` | Yes | Get channel info |

### Error responses

Every response carries `X-Relay-Origin`. Rows below are the answers the relay produces itself (`X-Relay-Origin: relay`). Anything else, including every Discord `4xx` and a Discord `2xx`, is Discord's own status and body passed through unchanged (`X-Relay-Origin: discord`). The one exception is `/dm`, which keeps Discord's status but wraps the body as `{ok: false, step, body}`.

**Refused before anything reaches Discord.** These come back at once, so every caller receives them.

| Status | Body | Meaning |
|--------|------|---------|
| `401` | `{error: 'unauthorized'}` | `X-Relay-Auth` is missing or wrong, or the relay has no `RELAY_SHARED_SECRET` set. A `401` with `X-Relay-Origin: discord` is different: the relay's bot token was refused. |
| `400` | `{error: 'invalid_id', field}` | A channel, message or user id is not a Discord snowflake (17–20 digits, sent as a string). The `/messages` paging cursors `after` and `around` accept any 1–20 digit number, so `after=0` works. |
| `400` | `{error: 'channelId required'}`, `{error: 'channelId and messageId required'}`, `{error: 'channelId and name required'}`, `{error: 'channelId, messageId and emoji are required'}`, `{error: 'missing channelId/messageId/emoji'}` | A required field is missing (the wording depends on the route). |
| `400` | `{error: 'content must be a string'}` | `content` on `/reply` is not a string. `/dm` answers `{ok: false, error: 'userId and content required'}` for a missing or non-string `content`. |
| `400` | `{error: 'nothing to edit (need content or embeds)'}` | `/edit` with neither `content` nor `embeds`. |
| `400` | `{error: 'invalid emoji'}` | `/react` or `/reactions` with an emoji made only of dots. |
| `400` | `{error: 'autoArchiveDuration must be one of 60, 1440, 4320, 10080'}` | `/thread` with an archive duration Discord would refuse. |
| `400` | `{error: 'invalid_budget', field: 'X-Relay-Budget-Ms'}` | The budget header is not a whole number of milliseconds. Checked only after `X-Relay-Auth` passes. |
| `400` | `{error: 'invalid_json'}` | The body is not valid JSON. Checked only after `X-Relay-Auth` passes, so an unauthenticated request gets `401` instead. |
| `413` | `{error: 'payload_too_large'}` | The body is over 100 KB. |
| `415` | `{error: 'unsupported_encoding'}` or `{error: 'unsupported_charset'}` | The body's `Content-Encoding` or charset cannot be read. |
| `400` | `{error: 'invalid_body'}` | Any other body the relay could not read (for example, the upload was cut off). |
| `404` | `{error: 'not_found'}` | No such route. With `X-Relay-Origin: discord` it is Discord that did not find the channel, message or user. |
| `403` | `{error: 'mention_not_allowed', caller}` | A caller with its own key asked to ping a role or user outside its allowlist (`/reply`, `/edit`). |

`/dm` adds `ok: false` only to the refusals it makes itself: `{ok: false, error: 'userId and content required'}` and `{ok: false, error: 'invalid_id', field: 'userId'}`. A `401`, an `invalid_budget` and every body the relay could not read (`invalid_json`, `payload_too_large` and so on) are answered before `/dm` runs, in the same shape as on any other route, so check the status and not `ok`.

**Discord failed or was slow.** These depend on Discord, so how soon they arrive matters: a caller that has already timed out never sees them.

| Status | Body | Meaning | When it arrives |
|--------|------|---------|-----------------|
| `429` | `{error: 'rate_limited', retry_after, may_have_posted: false}` + `Retry-After` header | Discord kept rate-limiting past the relay's 30s window, past the caller's `X-Relay-Budget-Ms`, after a second `429` that carried no retry time, or while the relay was shutting down. Nothing was posted; resend after `retry_after` seconds. | At once when Discord's first `Retry-After` is already too long; otherwise after the relay has waited, up to 30s. Without `X-Relay-Budget-Ms` a caller with a shorter timeout is usually gone by then. With it, inside the budget. |
| `502` | `{error: 'discord_unavailable', discord_status, may_have_posted?, outcome_unknown?}` | Discord answered 5xx (`discord_status` is that status), the connection failed (`discord_status: null`), or a `2xx` body the relay needed to parse was not JSON. On `POST`/`PATCH` `may_have_posted: true`: check before resending, or you may post twice. On `DELETE`/`PUT` `outcome_unknown: true`. | A write: at once, it is never resent. A read, `DELETE` or `PUT`: after up to two resends with 0.6s and 1.2s pauses, fewer when the budget is short. |
| `504` | `{error: 'discord_timeout', discord_status, may_have_posted?, outcome_unknown?}` | Discord did not answer within 10s or before the caller's budget ended (`discord_status: null`), or sent its headers and then stalled on the body (`discord_status` is what it sent, e.g. `200`, so on a write the message has posted). Same rules as `502`, with one exception: when the budget ran out before the relay made the call, a write says `may_have_posted: false`, because nothing was sent. | With `X-Relay-Budget-Ms`, by the end of the budget. Without it, a write: after 10s, so the fleet plugins (5s) and lan-web (6s) never see it and a 10s caller only just does. A read, `DELETE` or `PUT` is tried up to three times, so up to about 32s. |
| `500` | `{error: 'relay_error'}` | The relay itself failed. `GET /health` also answers `500 {ok: false, error: 'Missing ...'}` when a required variable is unset. | At once. |

Once `/dm` has called Discord, every error body has `ok: false` and says which step failed: `step: 'create_dm_channel'` (no message can have been sent, so `may_have_posted: false`) or `step: 'send_dm'`. A DM channel Discord created without an id is `502 {ok: false, error: 'no dm channel id', step: 'create_dm_channel', may_have_posted: false}`.

**Answers the relay rewrites.** A `DELETE` that was resent after a 5xx or timeout and then got `404` answers `204`, because the first attempt may have deleted it. `GET /reactions` answers `200` with `roles: null` and `X-Relay-Partial: true` for a reactor whose roles could not be read (below).

Every request except a healthy `/health` or `/` is logged as one line when it finishes, `RELAY_REQ status=... <method> path=... ms=... origin=relay|discord caller=... source=... xff=...`. If the caller hangs up first, `RELAY_GONE <method> path=... ms=... caller=... source=... xff=...` is logged at once, and the `RELAY_REQ` line follows with `caller_gone=true` when the relay knows the outcome; its `status` is then the answer nobody received. Every `400`, `401`, `403`, `413` and `415` the relay originates itself also logs `RELAY_REFUSED status=... <method> path=... reason="..." [field=...] [len=...] caller=...` (`caller=-` before authentication; `len` is the length of a rejected id, never the id). Header values, including `X-Relay-Auth`, are never logged, and the bot token is cut out of every error the relay logs or returns; `X-Relay-Source` and `X-Forwarded-For` are logged only after stripping every character a label or address cannot contain.

`GET /reactions` pages through reactors 100 at a time up to 1,000, and sets `X-Relay-Truncated: true` when it stops there. A reactor whose roles could not be looked up (the channel or member lookup failed or stayed rate-limited) has `roles: null`, not `[]`, and the response carries `X-Relay-Partial: true`; `[]` means the lookup worked and found no roles, or the user has left the guild.

---

## Configuration

### Required Environment Variables

| Variable | Description |
|----------|-------------|
| `DISCORD_BOT_TOKEN` | Discord bot token |
| `RELAY_SHARED_SECRET` | Shared secret for `X-Relay-Auth` header |

### Optional

| Variable | Description |
|----------|-------------|
| `PORT` | Server port (default: 8080, Cloud Run sets this) |
| `RELAY_KEYS_JSON` | DR5/DR4 per-caller identity. JSON array of `{id, secret, mentions:[...]}`. A caller matching one of these entries may only pass the listed role/user IDs in `allowed_mentions`. A caller still authenticating via `RELAY_SHARED_SECRET` (or, during a rotation, `RELAY_LEGACY_SECRET`) is unrestricted — see Key Design Decisions. |
| `RELAY_LEGACY_SECRET` | **Rotation window only.** Accepted on `X-Relay-Auth` alongside `RELAY_SHARED_SECRET`, so fleet instances can migrate across a nightly restart. Each use logs `AUTH_LEGACY_SECRET_USED`; when that line goes quiet, every caller has migrated and the variable can be unset to close the window. Leave unset normally. |

### Client Configuration

**KTP plugins** (`discord.ini`):
```ini
discord_relay_url=https://your-relay-xxxxx.run.app/reply
discord_channel_id=1234567890123456789
discord_auth_secret=your-secret-here
```

---

## Deployment (Google Cloud Run)

The production service is named `discord-relay` (project `ktp-score-bot`),
running 512Mi / concurrency 80 / timeout 300s.

```bash
gcloud run deploy discord-relay \
  --source . \
  --region us-central1 \
  --platform managed \
  --allow-unauthenticated \
  --update-env-vars "RELAY_SHARED_SECRET=xxx,DISCORD_BOT_TOKEN=xxx" \
  --memory 512Mi \
  --concurrency 80 \
  --timeout 300
```

> ⛔ **`--update-env-vars`, never `--set-env-vars`.** `--set-env-vars` replaces the
> WHOLE environment block, so it silently drops every variable not named on that
> one line — including `RELAY_KEYS_JSON` and `DISCORD_BOT_TOKEN`. To remove a
> single variable use `--remove-env-vars NAME`; after any env change, describe the
> service and confirm the variables you did *not* touch are still present.

### Update

Deploy from a clean, detached worktree at `origin/main`, never from a working
checkout: `--source .` uploads whatever sits in the directory, so the image is
the directory, not the commit. Env vars carry over between revisions — no need
to re-set them:

```bash
git fetch origin
git worktree add --detach ../relay-deploy origin/main
cd ../relay-deploy
gcloud run deploy discord-relay --source . --region us-central1 --project ktp-score-bot
cd - && git worktree remove ../relay-deploy
```

`.gcloudignore` and `.dockerignore` keep `.env*`, `.claude/`, `.github/` and
`test/` out of the upload and the image. The container runs as the `node` user.

### Logs

```bash
gcloud beta run services logs tail discord-relay --region us-central1 --project ktp-score-bot
```

A failed delivery is visible only here: the fleet plugins never read the HTTP status. Two log-based alerts are worth having, on `RELAY_REFUSED` (a host with a bad channel id or a stale secret) and on bursts of `RELAY_REQ status=502` or `status=504` (Discord failing for everyone). For example, as Cloud Logging filters:

```
resource.type="cloud_run_revision" AND resource.labels.service_name="discord-relay" AND textPayload:"RELAY_REFUSED"
resource.type="cloud_run_revision" AND resource.labels.service_name="discord-relay" AND textPayload=~"RELAY_REQ status=50[24] "
```

---

## Key Design Decisions

- **Stateless** - Each request is independent. The service runs with `--min-instances=1`, so it does not scale to zero (see `CLAUDE.md` for why).
- **Retry with backoff** - A `429` is resent on every method, honouring Discord's `Retry-After` (header or body `retry_after`), until 30s have passed since the first attempt; a wait that would run past that ends the request at once with a `429` to the caller. A 5xx or transport error on a write (`POST`/`PATCH`) is terminal and surfaced, never resent — the write may already have committed. Reads retry those with exponential backoff. Each outbound request carries a 10s timeout, or what is left of the caller's `X-Relay-Budget-Ms` if that is shorter.
- **Mentions stripped by default** - outgoing messages default to `allowed_mentions: { parse: [] }`; callers may pass an explicit `allowed_mentions` on `POST /reply` or `POST /edit` to opt in (used by the crash reporter, perf rollup and fleet health). `/dm` sends none.
- **Per-caller identity + ping scoping (DR5/DR4)** - `RELAY_KEYS_JSON` lets each caller carry its own secret and its own allowlist of role/user IDs; `requireAuth` sets `req.caller` from whichever key matched, and `POST /reply` / `POST /edit` reject an `allowed_mentions` that names an ID outside that caller's list (403, before the request ever reaches Discord) — including a `parse:["everyone"|"roles"|"users"]` attempt to sidestep the list. A caller still authenticating via `RELAY_SHARED_SECRET` (or `RELAY_LEGACY_SECRET` during a rotation window) is a "wildcard" caller and keeps the unrestricted passthrough above — that grandfathers today's crashreporter `@everyone` and perf-rollup/fleet-health pings until each is issued its own key. Every request's `RELAY_REQ` line carries `caller.id`.
- **Interactive components passthrough** - `POST /reply` forwards an optional `components` array (action rows with buttons/selects). It was added for the KTPAdminBot Acknowledge button; verdict embeds now go out through KTPAdminBot itself, so that the clicks reach the process that handles them. The field stays: endpoints only change additively.
- **Content truncation** - Messages capped at 1900 chars (Discord limit is 2000)
- **Emoji cache** - In-memory 60s TTL for guild emoji lookups

---

## Related Projects

**KTP Stack:**
- [KTPMatchHandler](https://github.com/afraznein/KTPMatchHandler) - Primary consumer (match events)
- [KTPCvarChecker](https://github.com/afraznein/KTPCvarChecker) - Cvar violation alerts
- [KTPAdminAudit](https://github.com/afraznein/KTPAdminAudit) - Admin action logging

**External:**
- [Discord API Documentation](https://discord.com/developers/docs/intro)
- [Google Cloud Run Documentation](https://cloud.google.com/run/docs)

See [CHANGELOG.md](CHANGELOG.md) for version history.

---

## License

MIT License - See [LICENSE](LICENSE) for full text.
