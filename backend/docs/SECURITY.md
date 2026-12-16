# B0SS server — security

Read this before touching auth, the agent, the sandbox, or anything that
handles a secret. The short version:

> **The platform is locked down. The hunting agent is not.**
> Security here means nobody can capture B0SS's resources — no account
> takeover, no stolen keys, no server hijack, no sandbox escape. It does
> **not** mean limiting what the agent may do to an in-scope target: the
> agent has full free will and a full-strength toolset for recon, detection,
> verification and reporting, and is built to replace bug bounty hunters.

## The one guardrail: scope / authorisation

The agent may only touch a target that is:

1. **in scope of a program the user is enrolled in** (via Armory — HackerOne /
   Bugcrowd structured scopes, synced from the platform), or
2. **an asset the user verified they own** (DNS TXT / file verification).

`src/services/scope.js` resolves the allowed set per hunt and the tools refuse
out-of-scope targets (`scope guard` — tested). Program rules and rate limits
are respected: this protects the user's platform accounts from bans and the
user from legal trouble. There are **no** predefined playbooks or forbidden
techniques inside scope — the agent plans its own hunt.

Cycle 13 made this asset-exact and per-hunt bound:

- **Asset-exact matching** (`src/lib/scopeMatch.js`): an asset authorises
  exactly what it names — scheme, host, effective port (scheme defaults
  canonicalised) and path prefix with a segment boundary. `*.example.com`
  is subdomains only, never the apex; `api.example.com` is that host only,
  never its subdomains; `https://api.example.com/app` is https:443 under
  `/app` only. Userinfo/backslash/encoded-host/encoded-separator tricks
  never match. Deny rules match more broadly (subdomains, scheme/port
  insensitive, deep-decoded path) and always win, method-aware with the
  actual hop method on every fetch path (http_fetch, differential, blind,
  retest, browser, sandbox `run_command`).
- **One scope source per hunt**: a hunt is bound to the public program
  verified for that chat, one Armory program (`get_program_scope`
  `bind:true`), or the user's verified owned site(s) (`verify_ownership`).
  Tools and coverage use only the bound source — never a merge of every
  linked program + owned assets. Legacy default: an unbound chat whose
  account has exactly one source implicitly binds to it; several sources
  authorise nothing until bound; no chat is an inventory view and never
  authorises a target.
- **Credentials**: vault secrets are exact-host bound (`*.host` only when
  explicitly listed, never the apex; no host = no resolution);
  Authorization/Cookie/API-key/token headers are stripped on cross-origin
  and https→http downgrade redirects (same-origin and upgrade keep them);
  audit-log args and `http_fetch` request/response echoes are deep-redacted
  (nested headers, URL query, JSON/form body secrets).
- **SSRF**: a host is resolved once, refused if **any** answer is
  non-public (complete IPv4/IPv6 special ranges incl. CGNAT, benchmarking,
  documentation, multicast, ULA, link-local/metadata, v4-mapped/translated/
  NAT64/6to4 embeddings), and the connection is pinned to the validated
  addresses (custom lookup) so DNS rebinding cannot steer it internal.
  Response bodies stream under a hard cap and abort oversized. The browser
  cannot pin DNS, so its SSRF guard stays strict for every request.

## What the platform protects (OWASP ASVS L2)

| Area | How |
|---|---|
| Transport + headers | `helmet` (incl. CSP), HSTS in production, strict CORS (`CORS_ORIGINS` allow-list, credentials only for those origins), `TRUST_PROXY` so rate limits see the real IP |
| Auth | argon2id password hashing; JWT access tokens (7 d) + rotating refresh tokens with **reuse detection** (a replayed refresh token revokes the whole session family); sessions list + revoke-others; wrong password is 403 `wrong_password`, never 401 |
| Guests | One guest per device: only a SHA-256 of the browser's random 128-bit device id is stored (unique index). New guests capped per IP per day (`GUEST_MAX_NEW_PER_IP_PER_DAY`, hashed IP). Guests can hunt but can't link Armory platforms, connectors or top up (403 `guest_restricted`). Upgrading keeps the user id and unlinks the device, so the device can never reopen a saved account without its password. "Device" = browser storage; it is not hardware binding |
| Google message gate | Accounts without Google linked (guests and email/password) get `GUEST_MESSAGE_LIMIT` messages (default 1), counted atomically on the Mongo account (`$inc` with a `< limit` filter, so parallel tabs can't both get through) and never in per-user storage, so new chats or a `/data` wipe don't reset it. Enforced server-side on send, regenerate, call start and each spoken call turn (403 `google_login_required`, not 401, so the session stays). `POST /auth/link/google` verifies the ID token like `/auth/google` (signature, `aud`, `iss`, expiry, `email_verified`) and refuses a Google account already linked elsewhere (409, plus the unique `googleSub` index for races) |
| Google sign-in | ID tokens verified locally: RS256 signature against Google's JWKS (cached per Cache-Control, refetched on unknown `kid`), `aud == GOOGLE_CLIENT_ID`, `iss` accounts.google.com, `exp`/`iat` with 60 s skew; `alg: none`/HS tricks rejected. Accounts are found by Google `sub`; an existing email account is linked only when `email_verified` is true. Invalid tokens are 422, never 401 |
| Authorisation | Every query is scoped by `userId` — chats, files, jobs, memories, approvals, vault requests. Tested: no IDOR (Bob cannot read/rename/delete Alice's hunt) |
| Validation | zod on every request body/query; unknown fields rejected where it matters; 400 carries the field name |
| Rate limiting | Login + signup, general API, and per-tool limits; Bugcrowd client honours 429 + `Retry-After` |
| Secrets | Only via env vars or the Secure Vault. Armory credentials and vault secrets are AES-256-GCM encrypted (key versioned, `ENCRYPTION_KEY`); the agent only ever sees a `vault:<id>` reference, never the value; secrets never appear in prompts, logs or API responses |
| SSRF | See Cycle 13 notes above: any-private DNS refusal, connection pinning to validated addresses, per-hop re-check, streamed body cap; browser requests SSRF-checked individually |
| Path traversal | The FS store rejects `..` and absolute paths; all per-user paths are built under `data/users/<userId>/` |
| Sandbox | `run_command` only runs through the Docker driver, disabled unless `SANDBOX_DRIVER=docker`; egress only to in-scope targets; no access to the internal network, metadata service, DB or secrets; CPU/memory/time limits |
| Uploads | 25 MB max, 10 attachments/message, type-checked, stored per-user, served only via short-lived HMAC-signed URLs |
| Errors | Safe messages only — no stack traces, no DB internals, no hint whether an email exists (signup/login behave identically for unknown accounts) |
| Audit | Every tool call is written to the per-user audit log (tool, args, duration, outcome); auth events and approvals are logged too |
| Admin analytics | `/admin/stats`, `/admin/users`, `/admin/activity`, `/admin/export.csv` check `ADMIN_EMAILS` on every request (403 for non-admins and guests; the list is env-only, never in source). The activity log (`ActivityEvent`) stores **metadata only**: event type, time, sign-in method, a coarse device label ("Chrome on Android"), and tiny allow-listed meta (`chatId`, `via`, hunt `outcome`, changed setting *names*). Never message/chat contents, secrets or IP addresses (tested). Mongo TTL deletes entries after `ACTIVITY_RETENTION_DAYS` (365). Search is regex-escaped; CSV cells starting with `= + - @` are neutralised (formula injection) |
| Support inbox | `/admin/inbox` and `PATCH /admin/inbox/:type/:id` use the same `ADMIN_EMAILS` guard (401 / 403). Admins see the submitter's id, name, email and avatar with each feedback/issue; diagnostics are present only when the user ticked "include diagnostics" (user agent, page URL, app version). Status is an enum (`open/read/resolved`), validated |
| Reactions | Only the eight allowed emoji are accepted (strict zod); the user can react only to assistant messages, B0SS only to the user message that started its turn, once. A reaction never triggers an LLM call; the note for the next turn is a fixed sentence with at most 80 characters of B0SS's own reply |
| Profile photos | The Google `picture` claim is stored only from a verified ID token and only exposed if it is an `https` URL on a Google photo host (no `javascript:`/`data:`/foreign hosts). Shown with `referrerpolicy="no-referrer"` |
| Status labels | The live avatar label is built from tool names + arguments, then redacted (URL query/fragment/userinfo, secret-looking `key=value`, `Bearer`, JWT, `ghp_`/`sk-`/`AKIA`/`AIza` keys, long random strings) and capped at ~60 chars (`services/statusLabel.js`, tested) |
| Schedules & reminders | Per-user caps (`SCHEDULE_MAX_ACTIVE_PER_USER` 20, `SCHEDULE_MIN_INTERVAL_MINUTES` 5, `REMINDER_MAX_PENDING_PER_USER` 50); runs are claimed with a Mongo lease so a run fires once; a scheduled run does not bypass the Google message gate |
| Voice calls | `end_call` / `mute_user` tools exist only in call turns; idle auto-hang-up (`CALL_IDLE_PROMPT_SEC` 45 / `CALL_IDLE_HANGUP_SEC` 15) caps idle cost and never fires while B0SS speaks, a tool runs or the caller is muted |
| Dependencies | `npm audit` on every change; lockfile committed |

## What is NOT restricted (by design)

- The agent's recon/detection/verification/reporting capability inside scope.
- The agent's choice of tools, order of operations, and depth of investigation.
- Outbound requests to in-scope targets (the SSRF guard only blocks
  non-public addresses and off-scope hosts).

If you are adding a restriction to the agent, stop and check: is it protecting
the platform, or is it limiting the hunt? Only the former belongs here.

## Credential handling rules

- **Never** paste a token/key into chat, code, or a ticket. Production secrets
  arrive via secure links only (Secure Vault capture page).
- A GitHub PAT, Cloudflare token, MongoDB URI or AI key that was ever pasted
  in chat is treated as exposed and must be revoked/rotated.
- `ENCRYPTION_KEY` rotation: several keys may be given as
  `1:<key>,2:<key>` — the highest version encrypts, all listed versions can
  decrypt. Rotate by adding the new version, re-encrypting, then removing the
  old one.
- `JWT_SECRET` must be ≥ 32 chars in production. `URL_SIGNING_SECRET` signs
  download URLs — rotate it and old links simply stop working.
- `ALLOW_PRIVATE_NETWORK_TARGETS` exists **only** for tests/dev against local
  mocks. It is refused in production (the server will not start with it on).

## Data controls

- `POST /v1/data/export` produces a full export (account + hunts + memory +
  files manifest) as a signed download; `GET /v1/data/export/:exportId`
  fetches it.
- `POST /v1/data/import` restores an export (validated, per-user).
- `POST /v1/data/reset` wipes everything under `data/users/<id>/` (hunts,
  messages, event logs, memory, files, workspace, approvals, notifications,
  call transcripts, the per-user tool audit log), plus in Mongo: Armory
  credentials/programs/reports, Secure Vault secrets, platform submissions,
  connector tokens, permission grants, jobs, schedules, live-sync events, the
  user's admin activity-log entries and the agent's learned profile. It keeps
  the account, settings, sessions, wallet/usage history and support tickets.
  It requires the exact confirmation string `"RESET B0SS"` and is
  irreversible — there is no undo and no soft delete.
- There is **no account-deletion endpoint yet**. Until there is, deleting an
  account is a manual admin job: run Reset, then delete the user's `User`,
  `Session`, `Settings`, `Permission`, `Feedback`, `Issue`, `WalletTransaction`,
  `Topup`, `UsageEvent`, `UsageCounter` documents.

## Known limits / things to check before go-live

- Theme contrast in the frontend was checked by eye only, not measured
  against WCAG AA.
- Payments are manual UPI: tokens are credited only by an admin approving a
  submitted UTR (unique index stops a UTR being reused). The admin must check
  the bank before approving — the UTR itself is not proof of payment.
- The FS storage driver needs a persistent volume (see `README.md`).
- The Docker sandbox image (`b0ss/hunter-tools`) is referenced but not yet
  built in this repo — `run_command` stays disabled until it exists.
- `npm audit` is blocked in this sandbox (registry policy denies the audit
  endpoint) — it must run in CI on every push, or on a dev machine with full
  registry access.
