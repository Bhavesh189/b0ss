# B0SS server — architecture

Node 20+ / Express API + worker for the B0SS bug-bounty agent. One repo folder
(`backend/`) in the monorepo; the React frontend lives in `frontend/`.
The frontend contract this server implements is `frontend/docs/API_CONTRACT.md`.

## The two stores (deliberate split)

| Store | Holds | Where |
|---|---|---|
| **MongoDB** | Account-level data only: accounts, sessions (refresh tokens), settings, Armory platform credentials (AES-256-GCM), wallet ledger, permissions, jobs queue | `MONGODB_URI` (Atlas in prod; in-memory for dev/tests) |
| **Per-user storage layer** | Chats, messages, long-term memory, activity, jobs' event log, tasks, goals, feed posts, uploaded files, per-user workspace | `DATA_DIR` (default `./data`, layout `data/users/<userId>/…`); an S3-compatible driver can replace the filesystem one later |

Rationale: account data is small, relational-ish and needs indexes; hunt data is
append-heavy, per-user and must survive a database wipe of the account store
independently. The filesystem driver **needs a persistent volume in production**
— Render/Railway/Fly ephemeral disks lose `data/` on every deploy/restart.

## Module map (capability → file)

| Capability | Module |
|---|---|
| HTTP app, middleware order, `/v1` mount, voice WS upgrade | `src/app.js`, `src/server.js` |
| Config (all env, validated once, fail-fast in prod) | `src/config/env.js`, `src/config/limits.js` |
| Auth: argon2id passwords, JWT access + rotating refresh tokens with reuse detection | `src/services/accounts.js`, `src/middleware/auth.js`, `src/routes/auth.js` |
| Per-user storage: path-safe FS store, atomic writes, locks, collections, event log, workspace | `src/storage/fsStore.js`, `userData.js`, `eventLog.js`, `workspace.js` |
| Agent turn loop (plan → tools → observe → reply), compaction, token budgets, checkpoint/resume | `src/services/agent.js` |
| Sub-agents: spawn/list with inherited context, depth + concurrency limits, results back into the hunt | `src/services/agent.js` (`spawnSubagent`, `runSubagent`) |
| LLM client: OpenAI-compatible chat completions, cheap/strong model routing, token estimate, small response cache | `src/services/llm.js` |
| Memory: hash-embedding retrieval (local cosine fallback), extraction with supersede, tasks | `src/services/memory.js` |
| Scope guard: in-scope resolution from Armory programs + verified-owned assets, wildcard/CIDR match, SSRF guard | `src/services/scope.js` |
| Tool registry (every call audit-logged): web search/fetch, headless browser, sandboxed commands, file tools, memory tools, approvals, vault, sub-agents, feed/schedule/goal, reports (Markdown → PDF) | `src/services/tools.js` |
| Approvals + Secure Vault credential requests, notifications | `src/services/agentCore.js` |
| Durable jobs: Mongo-backed queue, leases + heartbeat, checkpoints, resume after restart, cancel/pause | `src/services/jobs.js`, `src/worker.js` |
| SSE hunt streaming: replay from `?after=<seq>` then live tail | `src/services/agent.js` (`streamHuntEvents`), `src/routes/chats.js` |
| Armory: HackerOne + Bugcrowd clients, verify-before-store, program/scope/report sync, caching + backoff | `src/services/armory.js`, `src/routes/armory.js` |
| Voice: Kokoro + Piper TTS (free, local sidecars), call WebSocket | `src/services/voice.js`, `src/routes/voice.js` |
| Integrations: OAuth connectors, wallet (verified-webhook-only crediting), data export/import/reset, support | `src/services/integrations.js`, `src/routes/integrations.js`, `src/routes/data.js` |
| Routes (one file per resource group) | `src/routes/*.js` |
| Crypto (AES-256-GCM), error shape, logging, pagination | `src/lib/crypto.js`, `errors.js`, `logger.js`, `pagination.js` |

## Request flow

```
client ──► helmet/CORS/rate-limit ──► auth (Bearer JWT) ──► zod validation
        ──► route handler ──► service ──► MongoDB and/or per-user storage
```

Errors are always `{error:{code, message, details}}`. 401 means only
"session missing/invalid/expired". Wrong password is 403 `wrong_password`;
a rejected platform token is 422 `platform_unauthorized` — never 401.

## Hunts and jobs

A user message starts a **turn job** (`kind: 'turn'`, one per chat message).
The API process runs an inline worker by default (`WORKER_MODE=inline`);
`src/worker.js` runs the same loop as a separate process for production.

```
queued ──► running (lease 60 s, heartbeat every 20 s) ──► done / failed
   ▲            │  waiting (approval / vault / sub-agent) ──► queued (resume)
   └────────────┘  cancelled / paused
```

- **Lease + re-claim:** a crashed worker's `running` job with an expired lease
  is re-claimed and resumes from its checkpoint (transcript, steps, tokens).
  Re-claims clear the lease and re-queue with `runAfter = now`.
- **Waiting is never a failure.** A `WaitingError` (approval, vault, sub-agent)
  leaves the job alone and releases its lease, so whichever side resumes it
  (user decision, sub-agent completion) leaves it immediately claimable.
  If every awaited sub-agent already finished before the parent paused, the
  worker re-queues the parent itself instead of waiting forever.
- **Backoff:** a real failure re-queues with `attempts * 5 s` backoff; after
  3 attempts the job is `failed` with the error message stored.
- **Cancel/pause:** `POST /v1/jobs/:id/cancel|pause`; cancelling a running turn
  is cooperative — the loop checks `cancelRequested` between steps.

## Agent loop

`runTurn(job)` — one LLM turn per job claim, resumable via checkpoint:

1. Load checkpoint (transcript, steps, tokens) or build a fresh transcript:
   system prompt + chat history + a **memory context block** retrieved for the
   user's message (long-term memory is consulted before every reply).
2. Stream the LLM reply (`delta` events), run tool calls **in parallel** when
   independent, feed results back, repeat up to `AGENT_MAX_STEPS` (default 40).
3. `check-before-act`: before action tools, the agent re-reads relevant memory,
   past hunts and the task list, so it never redoes or contradicts earlier work.
4. Save the reply, generate a title (fast model), extract durable memories
   (fast model, supersede-not-duplicate), post a notification.
5. **Compaction:** when the transcript passes the token budget, the oldest
   turns are summarised (fast model) and replaced by the summary.

The agent is **non-scripted**: no playbooks, no fixed recon sequence. It plans
itself, follows leads, and picks tools dynamically. The only guardrail is
scope/authorisation (see `docs/SECURITY.md`).

## SSE streaming

`GET /v1/chats/:id/events?after=<seq>` replays persisted events from the
chat's event log, then tails live ones. Every event carries `seq`.
Closing the stream detaches; it never cancels — stop with
`POST /v1/chats/:id/cancel`.

Events: `user_message`, `status` `{state, label}` (thinking/searching/scanning/
recon/writing/idle), `delta` (streamed reply text), `tool` `{job}`,
`approval` `{approval}`, `done` `{message, chat}`, `error`.

## Tools

`src/services/tools.js` — `web_search`, `http_fetch`, `browser_open`,
`run_command` (Docker sandbox driver; disabled unless `SANDBOX_DRIVER=docker`),
`memory_search`, `read_past_messages`, `list_past_jobs`, `task_list`,
`task_update`, `file_read`, `file_write`, `list_dir`, `share_file`,
`write_report` (Markdown → PDF, hand-rolled), `list_programs`,
`get_program_scope`, `request_approval`, `request_vault_secret`,
`spawn_subagent`, `feed_post`, `create_schedule`, `create_goal`.
Every call is written to the per-user audit log with arguments, duration and
outcome. Tool results are capped (8 kB into the transcript).

## Memory

- **Short-term:** the turn transcript, compacted as above.
- **Long-term:** per-user memory entries with source refs and a hash embedding
  (local cosine similarity; no external embedding service required). Retrieval
  scores by keyword + 5-letter prefix matching ("report" ~ "reports").
  Extraction supersedes an older entry on the same topic instead of duplicating
  it. Memories are editable/deletable via `GET/PATCH/DELETE /v1/memories`.
- **Tasks:** per-user `open / in_progress / done / blocked` task list, kept by
  the agent (`task_list` / `task_update`) so work is never redone.
- **Goals:** user goals (`/v1/goals`), created by the user or the agent.

## Armory (bug-bounty platforms)

Provider interface in `src/services/armory.js`; HackerOne and Bugcrowd are
implemented, Intigriti/YesWeHack are stubs for later. Credentials are verified
against the live API **before** being stored, encrypted with AES-256-GCM, and
never returned in API responses. Programs, structured scopes and reports are
synced into MongoDB with caching + backoff (Bugcrowd: 60 reads/min, 429 with
`Retry-After` honoured).

- HackerOne: `https://api.hackerone.com/v1`, HTTP Basic (API username + token),
  JSON:API, `page[number]/page[size] ≤ 100`.
- Bugcrowd: `https://hacker-api.bugcrowd.com/v1`, header
  `Authorization: Token <username>:<password>` (both parts of the issued API
  token — never the account password), `limit ≤ 100` + offset, `has_more`.

## Voice

- `GET /v1/voices` lists free TTS voices only (Kokoro + Piper sidecars;
  `KOKORO_URL` / `PIPER_URL`). With neither configured it returns an empty
  list — never a fake voice.
- `POST /v1/tts` synthesises via the configured sidecar.
- Calls: `POST /v1/calls` + WebSocket at `{socketUrl}?callId=`. The token goes
  in the **first frame** `{"type":"auth","token":…}` (never in the URL); bad
  auth closes the socket with `4401`; 5 s auth timeout. Server frames: `state`
  (connecting/listening/thinking/speaking/ended), `status`, `caption`, `audio`
  (base64), `error`. STT is pluggable (`STT_URL`, e.g. faster-whisper);
  browser-side STT is the default when no STT service is set.

## Wallet

Top-up only, manual UPI (no gateway). `POST /v1/wallet/topups` creates a UPI
order (QR / link with the exact INR amount, India only); the user submits the
UTR (`POST /v1/wallet/topups/:id/submit`); crediting happens **only** when an
admin approves it in Admin → Payments (atomic, exactly once). With
`PAYMENT_PROVIDER=off` the endpoint answers `503 payments_unavailable`.

## Testing

No real keys are used in tests. `tools/mock-llm.js` is a local
OpenAI-compatible LLM server (port 11434) with deterministic scripted
responses including tool calls and streaming; `tools/mock-platforms.js`
mocks HackerOne (11435) and Bugcrowd (11436). Tests use
`mongodb-memory-server` (binary cached) and a real HTTP server + inline worker.

```sh
npm test          # 31 tests: e2e hunts, jobs, security (SSRF, IDOR, scope guard)
```

`test/helpers/setup.js` boots the mocks, an in-memory Mongo (dbpath inside the
test tmp dir — `/tmp` is a small tmpfs), and the app with `PUBLIC_API_URL`
pointed at the ephemeral test server.
