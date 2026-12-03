# What personal data the B0SS backend stores

An exact inventory taken from the code (`src/db/models/*`, `src/services/*`,
`src/storage/*`) — the source for the Privacy Policy (India DPDP Act 2023).
If you change what is stored, update this file in the same commit.

"Reset" = `POST /v1/data/reset` (Settings → Data controls → Reset B0SS).
There is **no account-deletion endpoint yet**; deleting an account is a
manual admin job today (see `SECURITY.md` → Data controls).

## MongoDB (MongoDB Atlas in production)

| Collection | Personal fields | Kept for | Reset deletes? |
| --- | --- | --- | --- |
| `users` | name; email (guests get a synthetic `…@guest.b0ss.invalid`); argon2id password hash (none for Google-only / guests); `googleSub` (Google account id), `googleEmail`, `googlePictureUrl` (Google profile photo URL, only from a verified ID token, https Google host only); `avatarKey` (uploaded photo); `isGuest`; `guestDeviceHash` = SHA-256 of the browser's random device id; `guestIpHash` = SHA-256 of the IP that created the guest account (used only for the "new guests per IP per day" limit); `freeMessagesUsed`; counters `loginCount`, `messageCount`, `huntCount`, `lastLoginAt`, `lastActiveAt`; `credits`, `balanceMinor`; createdAt/updatedAt | until account deletion | no |
| `sessions` | userId, coarse device label from the User-Agent ("Chrome on Android"), SHA-256 of refresh tokens, last active, revoked/expiry times. `location` exists but is never filled. **No IP stored.** | auto-deleted at expiry (`SESSION_TTL_DAYS`, 30) | no |
| `settings` | UI/assistant settings (theme, colours, font size, assistant name, reply language, voice, speaking style, avatar, notifications, tips, `improveModels`, sidebar, call auto-hang-up) + `profile`: facts the agent learned about the user | until deletion | `profile` cleared |
| `permissions`, `permissiongrants` | agent permission toggles; grants (label, connector, time) | until deletion | grants yes |
| `activityevents` (admin analytics) | userId, event type (signup, login, logout, guest_created, guest_upgraded, google_linked, message_sent, hunt_started, hunt_finished, settings_changed), time, sign-in method, coarse device label, tiny meta (chatId, via, hunt outcome, *names* of changed settings). Never message text, secrets or IPs | TTL `ACTIVITY_RETENTION_DAYS` (365) | **yes** |
| `userevents`, `usereventcounters` (cross-device sync) | copies of the user's own chat objects/messages/settings/reactions, sent only to the same account | TTL 2 days | yes |
| `jobs` | queue of agent work: title (from hunt title / first 60 chars of the message), status, token usage, errors, and **`payload.checkpoint` = the in-progress AI conversation (prompt incl. memories/profile, messages, tool results)** | no TTL — until Reset | yes |
| `schedules` | recurring hunts / reminders: title, prompt text, cron, timezone, chatId, run times | until cancelled / Reset | yes |
| `armorycredentials` | HackerOne/Bugcrowd API token (AES-256-GCM encrypted), masked key, account handle, status | until disconnected / Reset | yes |
| `armoryprograms`, `armoryreports` | read-only copies of the user's programs (scope, policy) and their platform reports (title, state, severity, bounty, URL, summary) | until Reset | yes |
| `vaultsecrets` | secrets the user typed into Secure Vault cards (encrypted), label, allowed hosts, field names, chatId | until Reset | yes |
| `connectortokens`, `oauthstates` | OAuth tokens for GitHub/Google/Slack/Notion connectors (encrypted), account label, scopes; OAuth state | tokens until disconnect/Reset; state TTL 10 min | yes |
| `platformsubmissions` | reports B0SS drafted/submitted: program, title, severity, CVSS, asset, body/PoC, impact, platform ids/URL, triage messages from the program, reply drafts | until Reset | yes |
| `feedbacks`, `issues` (support) | userId; feedback message + rating; issue title + description + optional diagnostics (user agent, page URL, app version — only if the user ticked it); `status` open/read/resolved; created/updated time. Admins see them with the user's name, email and photo | until deleted by admin / account deletion | no (kept with the account) |
| `topups`, `wallettransactions` | pack, amount, currency, credits, provider (`stripe`/`razorpay`), provider order/session id, webhook event id, status. **No card/UPI/bank data** (collected by Stripe/Razorpay on their pages) | until deletion (financial records) | no |
| `usageevents`, `usagecounters` | per AI call: userId, chatId, jobId, route (relay/direct), kind, model, token counts, estimated USD; daily/monthly totals. No prompt/reply text | events TTL 400 days; counters until deletion | no |

## Filesystem (`DATA_DIR/users/<userId>/`, a disk on the API host)

All of it is removed by Reset (`wipeUserStorage`).

- `chats.json` — hunt index (title, preview = first 120 chars of the latest message/reply, times, queued reaction notes).
- `hunts/<chatId>/messages.json` — every message: text, attachments, feedback, **reactions**, model/token meta; `events.jsonl` — the streamed event log (status labels, deltas, tool chips, approvals, reactions).
- `memory/items.json` — long-term memories (text, source chat, confidence, local embedding).
- `goals`, `feed`, `spaces`, `tasks`, `notifications`, `approvals` (approval / vault / connect cards), `owned-assets` (assets the user verified they own), `files.json` (upload metadata).
- `calls.json` — voice calls: voice id, start/end, end reason and **the full call transcript** (both sides, as text). Audio is not stored.
- Uploaded files and attachments; `profile/` uploaded avatar; `workspace/` files the agent wrote (notes, reports, PDFs); `exports/` data-export bundles (download link valid 1 h, file kept until Reset).
- `device-voices.json` — per browser (up to 5, keyed by a SHA-256 of the browser's random device id): a coarse label ("Chrome on Android") and the names/languages of the text-to-speech voices that browser offers (max 60), so the agent can suggest voices that exist on the user's device. Replaced on each report.
- `activity/<yyyy-mm>.jsonl` — per-user tool audit log: tool name, arguments (secret-looking keys redacted), duration, ok/error.

## Server logs (stdout → hosting provider's log viewer)

pino JSON lines; passwords/tokens/cookies/authorization redacted. Info/warn lines can carry a userId, tool name or error text; request-level lines (method + path + request id) only at `debug`. No IPs or message text are logged on purpose. Retention = the host's log retention (Render).

## IP addresses

Used in memory by the rate limiters (express-rate-limit, not persisted) and once at guest creation, stored only as the unsalted SHA-256 `guestIpHash`. Note: an unsalted hash of an IPv4 address can be brute-forced, so treat it as pseudonymised personal data, not anonymous.

## Third parties that receive personal data (backend side)

| Recipient | What | When |
| --- | --- | --- |
| **Google AI (Gemini API)** via `AI_BASE_URL` | the full prompt: system prompt with the user's learned profile, relevant memories, linked program scope, the hunt's messages, tool results (fetched pages, scan output), reaction notes; voice-call transcripts; text for titles, summaries and memory extraction | every agent turn / call turn |
| **Bhavesh's laptop AI relay** (`AI_RELAY_URL`, e.g. api.hackwithai.xyz via Cloudflare Tunnel) | the same AI requests, forwarded from there to the AI provider | when the relay is up |
| **Google Sign-In** | backend only downloads Google's public keys; it receives from Google: sub, email, email_verified, name, picture | Google login / link |
| **Stripe** | top-up id, **userId** (checkout metadata), pack price; the user enters card/email on Stripe's page | wallet top-up |
| **Razorpay** (fallback) | top-up id, pack id, amount | wallet top-up when Stripe isn't set |
| **HackerOne / Bugcrowd** | the user's API token (as auth) and report contents B0SS submits after approval | platform tools, autopilot |
| **Resend** (email, optional — only if `RESEND_API_KEY` is set) | user's email, name, report title and the program's triage reply | triage-reply alert |
| **Web search provider** (optional `WEB_SEARCH_URL`: SearXNG or Brave) | search queries the agent writes | `web_search` tool |
| **Hunt targets** | HTTP requests the agent makes, incl. secrets from Secure Vault for that host only | in-scope testing |
| **OAuth connectors** (GitHub, Google Drive/Gmail/Calendar, Slack, Notion — only when configured and connected) | OAuth code/tokens; data read through them | if the user connects one |
| **Voice services** (`KOKORO_URL`/`PIPER_URL` TTS, `STT_URL` speech-to-text — self-hosted, e.g. on the laptop) | text to speak; call audio chunks to transcribe | voice calls |
| **Render** (API hosting) | everything above at rest on its disk + logs | always |
| **MongoDB Atlas** | all MongoDB collections above | always |

Frontend-side recipients (GitHub Pages hosting, Cloudflare DNS for hackwithai.xyz, Google Identity Services script, any browser speech APIs, what is kept in `localStorage`) are outside this file — check the frontend.

## Gaps worth knowing

- No self-service account deletion (DPDP erasure). Reset keeps the account, sessions, wallet/usage history and support tickets.
- `settings.improveModels` is stored but nothing reads it: no data is used for training by B0SS itself (what the AI provider does is governed by its terms; check Google's Gemini API terms — the unpaid and paid tiers differ on whether prompts are used to improve Google's products).
- `guestDeviceHash` / `guestIpHash` are plain SHA-256 (no secret salt).
