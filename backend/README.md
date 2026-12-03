# B0SS server

Node 20+ / Express API + worker for **B0SS** — an autonomous bug-bounty agent
with a Muse-style interface. The React frontend lives in `frontend/`; this
folder is the backend that does the actual hunting.

- Non-scripted hunting agent: plans itself, follows leads, picks tools
  dynamically. One guardrail only — scope/authorisation (see
  `docs/SECURITY.md`).
- Server-side hunts: close the tab and the hunt keeps running; reopening
  replays the event log and tails live progress.
- Long-term memory, sub-agents, approvals + Secure Vault credential cards,
  per-user workspace with Markdown → PDF reports, Armory (HackerOne +
  Bugcrowd), free-voice TTS (Kokoro/Piper), scheduling, Feed, goals.
- Full architecture: `docs/ARCHITECTURE.md`. Security model:
  `docs/SECURITY.md`. Frontend contract: `../frontend/docs/API_CONTRACT.md`.

## Run it

```sh
npm install
cp .env.example .env   # fill in the required values
npm start              # API + inline worker on :8080
```

For a separate worker process (production):

```sh
WORKER_MODE=separate npm start   # API only
npm run worker                   # worker only (same env)
```

Development (auto-restart): `npm run dev`.

No database or AI key is needed to start it in dev: without `MONGODB_URI` it
uses an in-memory Mongo, and without `AI_BASE_URL`/`AI_MODEL` the agent
endpoints answer with an honest "AI not configured" error instead of faking
replies. Set `MONGODB_URI` for anything you want to keep.

## Test it (no real keys)

```sh
npm test
```

31 tests run against a self-built mock OpenAI-compatible LLM
(`tools/mock-llm.js`, port 11434) and mocked HackerOne/Bugcrowd
(`tools/mock-platforms.js`, ports 11435/11436), plus an in-memory Mongo.
Covers signup → login → hunt with tool calls → approval/vault flows →
sub-agent delegation → SSE replay → report files → memory recall, plus jobs
(lease/crash recovery/checkpoints), SSRF, IDOR and the scope guard.

To run the mocks by hand: `npm run mock:llm` (and see `tools/`).

## Environment

See `.env.example` — every variable is documented there. The ones that matter
most:

| Variable | Notes |
|---|---|
| `MONGODB_URI` | Atlas URI in prod. Required in production; dev falls back to in-memory |
| `JWT_SECRET` | ≥ 32 chars in production |
| `ENCRYPTION_KEY` | 32 bytes, base64 or hex; encrypts Armory creds + vault secrets |
| `URL_SIGNING_SECRET` | Signs short-lived download URLs |
| `AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY` | Any OpenAI-compatible chat completions API |
| `AI_FAST_MODEL` | Cheaper model for titles/memory extraction (defaults to `AI_MODEL`) |
| `KOKORO_URL` / `PIPER_URL` | Free TTS sidecars (see `docker-compose.yml`) |
| `PAYMENT_PROVIDER` / `UPI_ID` | Manual UPI top-ups (`manual_upi`, or `off`); an admin approves each UTR — no gateway |
| `SANDBOX_DRIVER` | Set to `docker` to enable `run_command` (needs the hunter image) |
| `DATA_DIR` | Per-user storage root. **Must be a persistent volume in prod** |

Production refuses to start without `MONGODB_URI`, `JWT_SECRET`,
`ENCRYPTION_KEY` and `URL_SIGNING_SECRET`, and refuses
`ALLOW_PRIVATE_NETWORK_TARGETS=1`.

## Deploy

`Dockerfile` + `docker-compose.yml` are included (API + worker + Kokoro TTS
sidecar). The compose file mounts a **named volume for `DATA_DIR`** — the
filesystem storage driver loses all hunts, memory and files if that volume is
ephemeral. On Render/Railway/Fly, attach a persistent disk to the same path
instead.

The frontend is deployed separately (GitHub Pages, `hackwithai.xyz`); point
its `VITE_API_BASE_URL` at this API's public URL + `/v1`.

## Google message gate

Accounts without a linked Google login (guests **and** email/password accounts) get
`GUEST_MESSAGE_LIMIT` messages (default 1: one message, one reply). After that every send,
regenerate and voice call returns `403 google_login_required` until Google is linked
(`/auth/guest/upgrade/google` for guests, `/auth/link/google` for others). The count lives on the
Mongo account document (`freeMessagesUsed`). See `src/services/messageGate.js`.

## Endpoint list (relative to `/v1`)

Auth: `POST /auth/signup|login|logout|refresh` · `POST /auth/guest` ·
`POST /auth/guest/upgrade` · `POST /auth/guest/upgrade/google` · `POST /auth/link/google` · `POST /auth/google` · `GET /me` · `PATCH /me` ·
`POST /me/avatar|password` · `GET /me/sessions` · `DELETE /me/sessions/:id` ·
`POST /me/sessions/revoke-others` · `GET /me/usage` · `GET|PATCH /settings`

Hunts: `GET|POST /chats` · `GET|PATCH|DELETE /chats/:id` ·
`GET /chats/:id/messages` · `POST /chats/:id/messages` (SSE stream) ·
`POST /chats/:id/messages/:mid/regenerate` ·
`PUT /chats/:id/messages/:mid/feedback` · `POST /chats/:id/cancel` ·
`GET /chats/:id/events?after=` (SSE replay + live) · `GET /chats/:id/jobs` ·
`GET /suggestions`

Agent: `GET /approvals` · `POST /approvals/:id/approve|deny` ·
`GET|POST /vault/requests` · `POST /vault/requests/:id/fulfil` ·
`GET /jobs` · `GET /jobs/:id` · `POST /jobs/:id/cancel|pause` ·
`GET|POST /schedules` · `PATCH|DELETE /schedules/:id` ·
`GET|PATCH|DELETE /memories` · `GET /notifications` · `POST /notifications/read`

Armory: `GET /armory/platforms` · `POST /armory/platforms/:platform/connect|test` ·
`DELETE /armory/platforms/:platform` · `GET /armory/programs` ·
`GET /armory/programs/:id` · `GET /armory/reports` · `GET /armory/reports/:id`

Files & content: `GET|POST /files` · `GET /files/:id/download` ·
`DELETE /files/:id` · `GET|POST /goals` · `PATCH|DELETE /goals/:goalId` ·
`GET /feed` · `GET|POST /spaces`

Integrations: `GET /connectors` · `POST /connectors/:id/connect` ·
`GET /connectors/:id/callback` · `DELETE /connectors/:id` · `GET /wallet` ·
`POST /wallet/topups` · `GET /wallet/transactions` ·
`POST /payments/webhook/:provider` · `GET|PATCH /permissions` ·
`DELETE /permissions/grants/:id` · `POST /data/export` ·
`GET /data/export/:exportId` · `POST /data/import` · `POST /data/reset` ·
`POST /support/feedback|issues`

Voice: `GET /voices` · `POST /tts` · `POST /calls` · `POST /calls/:id/end` ·
WebSocket `{socketUrl}?callId=` (auth in first frame, bad auth closes 4401).

## What's needed to go live

1. MongoDB Atlas URI (prod database).
2. An AI API key + provider/model (any OpenAI-compatible API; the builder
   supplies a strong model after testing).
3. A host with a persistent disk for `DATA_DIR` (Railway/Render/VPS — not
   Vercel; hunts run server-side).
4. Optionally: Kokoro/Piper TTS sidecars, your UPI ID for manual top-ups, OAuth
   client ids for connectors.

Secrets are collected via secure links only — never pasted in chat.
