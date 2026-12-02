# Discord Relay - Claude Code Context

> **IPs here are placeholders** — this repo is public. Real addresses resolve in
> the private root context (`KTP Git Projects/CLAUDE.md` § IP Addresses),
> which is deliberately not in any git repository.

**REQUIRED: Before modifying or deploying this service, invoke the `relay-dev` skill** (`.claude/skills/relay-dev/SKILL.md`). It carries the load-bearing passthroughs, compatibility contract, and deploy/verify checklist; do not edit server.js without it loaded.

**A design that ships as a document is NOT done** — every proposal in a docs-only PR becomes a
tracked board item in the same act (operator ruling 2026-09-14). See `DESIGN_DOCS_ARE_NOT_DONE.md`.

## Overview
Node.js/Express bot-token relay for the Discord API — send/edit/delete/read
messages, add/list reactions, and send DMs on behalf of KTP services that can't
hold a bot token themselves. Authenticated via the `X-Relay-Auth` shared-secret
header. Deployed on Google Cloud Run.

## Project Structure
- `server.js` - Main Express server
- `package.json` - Node.js dependencies
- `Dockerfile` - Container build definition
- `test/` - `node:test` suites against a stubbed `fetch` (`npm test`, run by CI)
- `README.md` - Full documentation
- `CHANGELOG.md` - Version history

## Local Development
```bash
# Install dependencies
npm install

# Set environment variables
export DISCORD_BOT_TOKEN="your-token"
export RELAY_SHARED_SECRET="your-secret"

# Run with auto-reload
npm run dev

# Or run directly
npm start
```

## Deployment
Deployed to Google Cloud Run as service `discord-relay` in project
`ktp-score-bot` (512Mi / concurrency 80 / timeout 300s). Env vars carry over
between revisions. Deploy from a clean detached worktree at `origin/main`, never
from the shared checkout (the image is whatever is in the directory):
```bash
gcloud run deploy discord-relay --source . --region us-central1 --project ktp-score-bot   # run inside that worktree
```
The full sequence is in the `relay-dev` skill.

⚠️ **1.3.0 is merged but NOT deployed.** `main` carries the 30s `429` window, the `502`/`504` bodies,
id validation and `/reactions` paging; the serving revision predates them. Until a new revision ships,
read caller behaviour from CHANGELOG 1.2.0, not from `server.js` on `main`.

⚠️ **The service runs with `--min-instances=1`** (since revision `00041-qll`, 2026-09-29). With scale-to-zero, the first
burst after 15–20 minutes of fleet-wide quiet hit a cold container, and the plugins' 3 s `/health` prewarm timed out on
every host in the same second. Keep it at 1, and do not "fix" timeouts by adding a plugin-side retry or raising
plugin timeouts: a `/health` retry adds cold-start load, and the relay deliberately never resends a POST. The cost is
one always-on instance; rollback is `--min-instances=0`.

## Key Endpoints
| Endpoint | Description |
|----------|-------------|
| `POST /reply` | Send message to channel |
| `POST /edit` | Edit existing message |
| `POST /thread` | Create a thread on a channel or from a message |
| `DELETE /delete/:channelId/:messageId` | Delete a message |
| `POST /react` | Add reaction to message |
| `GET /reactions` | List reactors with their roles |
| `POST /dm` | Send direct message |
| `GET /messages` | List channel messages |
| `GET /message/:channelId/:messageId` | Get one message |
| `GET /channel/:channelId` | Get channel info |
| `GET /whoami` | Bot identity |
| `GET /health` | Health check (no auth) |

The full list, with the error statuses, is in README § API Endpoints.

## Environment Variables

**Required:**
| Variable | Description |
|----------|-------------|
| `DISCORD_BOT_TOKEN` | Discord bot token |
| `RELAY_SHARED_SECRET` | Auth header secret |

**Optional:**
| Variable | Description |
|----------|-------------|
| `PORT` | Server port (default: 8080, Cloud Run sets this) |
| `RELAY_KEYS_JSON` | DR5/DR4 per-caller identity + ping-scoping: JSON array of `{id, secret, mentions:[...]}`. Unmatched callers fall back to `RELAY_SHARED_SECRET`/`RELAY_LEGACY_SECRET` as unrestricted "wildcard" callers — see README § Key Design Decisions. |
| `RELAY_LEGACY_SECRET` | Rotation window only — a second accepted secret, logged as `AUTH_LEGACY_SECRET_USED` on every use. Unset it to close the window. |

## KTP Integration (consumers)
- AMX plugins via `ktp_discord.inc` over KTPAmxxCurl (KTPMatchHandler, KTPCvarChecker, KTPFileChecker, KTPAdminAudit, KTPHLTVRecorder, ...)
- `ktp-scheduled-restart.sh` - nightly restart notifications
- KTPInfrastructure monitoring - crashreporter, perf-rollup, fleet-health, audit-fleet-drift, deploy.py
- KTPScoreBot-ScoreParser + KTPScoreBot-WeeklyMatches (Apps Script)
- KTPAntiCheat API ops alerts, KTPFileDistributor, KTPProfileAggregator
- **Not** KTPAdminBot: per-session verdict embeds and their Acknowledge button go from the AC API through the bot's own listener, so clicks reach the process that handles them

## Authentication
All authenticated endpoints require an `X-Relay-Auth` header, compared **timing-safe**
against `RELAY_SHARED_SECRET`. During a rotation window `RELAY_LEGACY_SECRET`, if set,
is also accepted — every such request logs `AUTH_LEGACY_SECRET_USED path=…`, and that
log going quiet is what makes the window safe to close. With `RELAY_SHARED_SECRET`
unset, every authenticated endpoint 401s regardless of the legacy value.

## Version
Read it from `package.json`; the outbound User-Agent takes it from there too.

## SSH Access (for debugging/logs)

For data server access, use Python/Paramiko:

**Server Credentials:**
| Server | Host | User | Password |
|--------|------|------|----------|
| Data Server | <DATA_SERVER_IP> | root | (SSH key auth) |

See `N:\Nein_\KTP Git Projects\CLAUDE.md` for paramiko SSH documentation.

## Related Projects
- `N:\Nein_\KTP Git Projects\KTPMatchHandler` - Primary consumer
- `N:\Nein_\KTP Git Projects\KTPCvarChecker` - Uses for violation alerts
- `N:\Nein_\KTP Git Projects\KTPFileChecker` - Uses for file alerts
