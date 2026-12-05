# KTP Discord Relay

HTTP relay service for KTP competitive infrastructure to Discord API. Version history: [CHANGELOG.md](CHANGELOG.md).

A Node.js/Express HTTP relay that forwards requests from KTP services to the Discord API V10. Stateless proxy deployed on Google Cloud Run that handles authentication, retry logic, and rate limiting.

Part of the [KTP Competitive Infrastructure](https://github.com/afraznein).

> 1.3.0 is deployed (Cloud Run revision `00042-j7z`, 2026-12-02). [CHANGELOG.md](CHANGELOG.md)
> records which commit each revision was built from.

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

**Optional `X-Relay-Budget-Ms`** (whole milliseconds, capped at 30000): how long the caller will wait for an answer. When Discord rate-limits the request and the next wait would run past that budget, counted from when the relay received the request, the relay answers `429` with `Retry-After` straight away instead of holding the request. Send a value a little below your own HTTP timeout, so the answer arrives before you give up. Without the header the relay holds a rate-limited request for up to 30s, which suits fire-and-forget callers such as the fleet plugins. A value that is not a whole number is refused with `400 {error: 'invalid_budget'}`. A caller that retries should send it: otherwise it can time out while the relay is still waiting, and the relay then posts the message after the caller has already decided to resend.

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

| Status | Body | Meaning |
|--------|------|---------|
| `400` | `{error: 'invalid_id', field}` | A channel, message or user id is not a Discord snowflake (17–20 digits, sent as a string). The `/messages` paging cursors `after` and `around` accept any 1–20 digit number, so `after=0` works. Nothing was sent to Discord. |
| `400` | `{error: 'content must be a string'}` | `content` on `/reply` or `/dm` is not a string. |
| `400` | `{error: 'invalid_budget', field: 'X-Relay-Budget-Ms'}` | The budget header is not a whole number of milliseconds. |
| `400` | `{error: 'invalid_json'}` | The body is not valid JSON. Checked only after `X-Relay-Auth` passes, so an unauthenticated request gets `401` instead. |
| `413` | `{error: 'payload_too_large'}` | The body is over 100 KB. |
| `429` | `{error: 'rate_limited', retry_after, may_have_posted: false}` + `Retry-After` header | Discord kept rate-limiting past the relay's 30s window, or past the caller's `X-Relay-Budget-Ms`. Nothing was posted; resend after `retry_after` seconds. Without the budget header a caller whose timeout is under 30s usually gives up before this arrives. |
| `502` | `{error: 'discord_unavailable', discord_status, may_have_posted}` | Discord answered 5xx. On a write `may_have_posted` is `true`: check before resending, or you may post twice. |
| `504` | `{error: 'discord_timeout', discord_status: null, may_have_posted}` | Discord did not answer within 10s. Same rule as 502 for writes. |
| `500` | `{error: 'relay_error'}` | The relay itself failed. |

`/dm` keeps `ok: false` in every error body. Discord's own 4xx answers are passed through unchanged.

Every request except a healthy `/health` or `/` is logged as one line when it finishes, `RELAY_REQ status=... <method> path=... ms=... origin=relay|discord caller=... source=... xff=...`. Every `400`, `401`, `403`, `413` and `415` the relay originates itself also logs `RELAY_REFUSED status=... <method> path=... reason="..." [field=...] [len=...] caller=...` (`caller=-` before authentication; `len` is the length of a rejected id, never the id). Header values, including `X-Relay-Auth`, are never logged; `X-Relay-Source` and `X-Forwarded-For` are logged only after stripping every character a label or address cannot contain.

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
- **Retry with backoff** - A `429` is resent on every method, honouring Discord's `Retry-After` (header or body `retry_after`), until 30s have passed since the first attempt; a wait that would run past that ends the request at once with a `429` to the caller. A 5xx or transport error on a write (`POST`/`PATCH`) is terminal and surfaced, never resent — the write may already have committed. Reads retry those with exponential backoff. Each outbound request carries a 10s timeout.
- **Mentions stripped by default** - outgoing messages default to `allowed_mentions: { parse: [] }`; callers may pass an explicit `allowed_mentions` on `POST /reply` or `POST /edit` to opt in (used by the crash reporter, perf rollup and fleet health). `/dm` sends none.
- **Per-caller identity + ping scoping (DR5/DR4)** - `RELAY_KEYS_JSON` lets each caller carry its own secret and its own allowlist of role/user IDs; `requireAuth` sets `req.caller` from whichever key matched, and `POST /reply` / `POST /edit` reject an `allowed_mentions` that names an ID outside that caller's list (403, before the request ever reaches Discord) — including a `parse:["everyone"|"roles"|"users"]` attempt to sidestep the list. A caller still authenticating via `RELAY_SHARED_SECRET` (or `RELAY_LEGACY_SECRET` during a rotation window) is a "wildcard" caller and keeps the unrestricted passthrough above — that grandfathers today's crashreporter `@everyone` and perf-rollup/fleet-health pings until each is issued its own key. Every authenticated request logs `caller.id`.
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
