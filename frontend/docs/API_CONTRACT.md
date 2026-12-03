# B0SS API contract

Everything the frontend expects from the backend. The REST adapter in
`src/services/rest/` is written against this document, and the mock adapter in
`src/services/mock/` returns the same shapes, so you can build the Node.js API
straight from it and flip the frontend over by setting `VITE_API_BASE_URL`.

- [Conventions](#conventions) (with [client modes](#client-modes))
- [Auth and account](#auth-and-account)
- [Chats and messages](#chats-and-messages) (with the streaming protocol and `status` events)
- [Voice calls](#voice-calls) (WebSocket protocol)
- [Goals](#goals) · [Feed](#feed) · [Files](#files-library) · [Spaces](#spaces)
- [Settings](#settings) · [Suggestions, voices and TTS](#suggestions-voices-and-tts)
- [Armory](#armory) (linked bug bounty platforms) · [Connectors](#connectors) · [Wallet](#wallet) · [Permissions](#permissions) · [Data controls](#data-controls) · [Support](#support)
- [Hunts run on the server](#hunts-run-on-the-server) (resume, cancel) · [Notifications](#notifications) · [Approvals](#approvals) · [Jobs](#jobs) · [Schedules](#schedules) · [Memories](#memories)
- [Suggested MongoDB models](#suggested-mongodb-models)
- [Endpoint checklist](#endpoint-checklist)

---

## Conventions

**Base URL.** All paths below are relative to `VITE_API_BASE_URL`, which ends in `/v1`
(for example `https://api.hackwithai.xyz/v1`). The frontend never adds a prefix of its own.

**Naming.** The UI calls chats **Hunts** ("New Hunt", "Recent Hunts"), but the API keeps
the `/chats` paths and the Chat object. Don't rename them on the server.

**Format.** JSON in, JSON out (`Content-Type: application/json`), except:

- chat replies, which stream as `text/event-stream`
- file, avatar and memory-import uploads, which are `multipart/form-data`
- `POST /tts`, which answers with audio
- `204 No Content` is fine for deletes and other empty answers

**Auth.** Every request carries `Authorization: Bearer <token>` (a JWT) once the user has
signed in. The token comes from `POST /auth/login` or `POST /auth/signup` and is kept in
`localStorage` under `b0ss.authToken`. On any `401` the frontend drops the session and
shows `/login`, so **`401` means only "the session is missing, invalid or expired"**. Never
use it for a wrong current password (`403 wrong_password`) or for credentials a bug bounty
platform rejected (`422 platform_unauthorized`).
The voice WebSocket can't send headers, so it passes the token as `?token=<token>` instead.

**IDs and dates.** IDs are opaque strings (a Mongo `ObjectId` as a hex string is fine).
Dates are ISO 8601 strings in UTC, for example `"2026-12-01T16:30:00.000Z"`. The
frontend does all date formatting itself ("Today", "2 Dec"), so never send display strings.

**Sizes and numbers** are plain numbers: file `size` in bytes, `progress` 0 to 100,
`readMinutes` as an integer. Money is always `{ amount, currency }` with `amount` in
**minor units** (paise for INR, cents for USD) and `currency` an ISO 4217 code.

**Pagination** is cursor based. List endpoints that page accept `?cursor=&limit=` and answer:

```json
{ "items": [ ... ], "nextCursor": "opaque-string-or-null" }
```

`nextCursor: null` means there are no more pages. The cursor is opaque to the
frontend, so encode whatever you like (an `_id`, a timestamp, an offset).
Default `limit` is 20; the sidebar asks for 30 chats and the chat screen for 50 messages.
Non-paged lists use the same `{ "items": [...] }` wrapper without `nextCursor`.

**Errors.** Any non-2xx response should have this body:

```json
{
  "error": {
    "code": "validation",
    "message": "Title is required",
    "details": { "field": "title" }
  }
}
```

`code` is what the frontend branches on (not the HTTP status alone). Use these:

| HTTP | `code` | When |
| --- | --- | --- |
| 400 | `validation` | Bad or missing input, out-of-range value, unknown enum. Put field info in `details`. |
| 401 | `unauthorized` | No token, bad token, expired session. **Only** this; the client logs out. |
| 403 | `forbidden` | Signed in, but not allowed (e.g. someone else's chat) |
| 403 | `wrong_password` | `POST /me/password`: the current password is wrong |
| 404 | `not_found` | The resource doesn't exist (also: unknown voice in `POST /tts`) |
| 409 | `conflict` | Duplicate or state clash |
| 409 | `email_taken` | `POST /auth/signup` / `PATCH /me`: the email is already registered |
| 409 | `not_a_guest` | `POST /auth/guest/upgrade*`: the account is already saved |
| 409 | `google_taken` | `POST /auth/guest/upgrade/google` / `POST /auth/link/google`: that Google account already has a B0SS account |
| 403 | `google_login_required` | Message gate: an account without Google linked (guest **or** email/password) used its free message(s) (`GUEST_MESSAGE_LIMIT`, default 1). Sent by `POST /chats/:id/messages`, `…/regenerate`, `POST /calls` and as a voice-socket `{type:"error"}` frame. Message: "Sign in with Google to keep chatting." The client shows the Continue-with-Google card and does **not** log out |
| 409 | `google_already_linked` | `POST /auth/link/google`: a different Google account is already linked |
| 400 | `use_guest_upgrade` | `POST /auth/link/google` called by a guest (guests use `/auth/guest/upgrade/google`) |
| 403 | `guest_restricted` | Guest accounts can't link Armory platforms, connect connectors or top up the wallet |
| 422 | `google_token_invalid` | Google ID token failed verification (signature, `aud`, `iss`, expiry). Not 401: the client must not log out |
| 422 | `google_email_unverified` | Google says the email isn't verified, so no account is created or linked |
| 503 | `google_not_configured` | `GOOGLE_CLIENT_ID` isn't set on the server |
| 409 | `not_available` | The platform or connector is `coming_soon` |
| 409 | `not_connected` | Armory action on a platform that isn't linked |
| 413 | `file_too_large` | Upload over the limit |
| 422 | `platform_unauthorized` | A bug bounty platform rejected the credentials. Shown inline; the client does **not** log out. |
| 429 | `rate_limited` | Too many requests. Add a `Retry-After` header. |
| 502 | `platform_unreachable` | The bug bounty platform couldn't be reached or answered with an error |
| 503 | `payments_unavailable` | No payment gateway is configured |
| 503 | `tts_unavailable` | No text-to-speech engine is configured |
| 5xx | `server` | Anything unexpected |

If the body is missing, the frontend derives `code` from the status. Client-side it
also produces `network`, `timeout`, `aborted` and `not_live` (the build has no API
configured, see [client modes](#client-modes)), which you never need to send.

**Timeouts.** Normal requests are aborted after `VITE_REQUEST_TIMEOUT_MS`
(20 s by default). For streams the timeout only covers the wait for the response
headers, so send headers immediately and keep the stream open as long as you need.

**CORS.** If the API lives on another origin, allow the site origin
(`https://hackwithai.xyz`, plus `http://localhost:5173` for development), the
`Authorization` and `Content-Type` headers, and `GET, POST, PUT, PATCH, DELETE`.

**Limits the UI already enforces** (validate them on the server too). These live in `src/config/app.js`:

| Limit | Value |
| --- | --- |
| Message length | 8,000 characters |
| Attachments per message | 10 |
| Max file size | 25 MB |
| Password length (sign up, change) | at least 10 characters |
| TTS text | 1,000 characters |

### Client modes

The frontend picks one of three modes at build time:

| Mode | When | Behaviour |
| --- | --- | --- |
| **rest** | `VITE_API_BASE_URL` is set | Talks to the API described here. |
| **dev mock** | Development builds only, with no `VITE_API_BASE_URL` | Uses the in-browser mock adapter. It starts **empty**; it only loads sample data when `VITE_MOCK_SEED=true`. Never shipped to production. |
| **standby** | Production build with an empty `VITE_API_BASE_URL` | Shows a calm pre-launch state and **calls nothing**. Any service call fails locally with `not_live`. |

---

## Auth and account

The UI needs a token and a user. Passwords are hashed (bcrypt/argon2) and never returned.
Auth is switched off in mock mode and can be switched off against a real backend
with `VITE_AUTH_ENABLED=false` while auth isn't built yet. In that case the
frontend skips `/login`, still calls `GET /me`, and expects the server to resolve a default user.

### User object

```json
{
  "id": "usr_1", "name": "Bhavesh", "email": "you@example.com", "avatarUrl": "https://…/avatar.png",
  "isGuest": false, "hasPassword": true, "googleLinked": false
}
```

`avatarUrl` is the uploaded avatar if there is one, otherwise the **Google profile photo**
(the ID token's `picture` claim, saved on Google sign-in, guest upgrade with Google and
`/auth/link/google`, and refreshed on every Google sign-in). Only `https` URLs on Google's
photo hosts are passed on. It may be `null`: the UI then shows the first letter of `name` in a
coloured circle (also when the photo fails to load). Photos load with
`referrerpolicy="no-referrer"`. The greeting uses `name` (not for guests).
Guests have `isGuest: true` and `email: null`. `hasPassword: false` (accounts made with
Google) means `POST /me/password` may omit `currentPassword`.

### `POST /auth/guest`

"Continue as guest" — one guest account per device.

```json
// request: deviceId = 128 random bits as 32 hex chars, made once and kept in localStorage `b0ss.deviceId`
{ "deviceId": "9f2c…32 hex" }

// 200
{ "token": "eyJhbGciOi…", "user": { "id": "usr_9", "name": "Guest 4F2A", "email": null, "isGuest": true, … } }
```

The server stores only a SHA-256 of `deviceId`; the same id always returns the same guest.
Brand-new guests are capped per IP per day (`429 rate_limited`, returning devices are not
affected). "Device" means that browser's storage: clearing site data makes a new guest.

### `POST /auth/guest/upgrade` · `POST /auth/guest/upgrade/google`

Signed in as a guest. Body `{ "name"?, "email", "password" }` or `{ "credential" }` (Google
ID token). Returns `{ "user" }` — the **same** user id, so every hunt, file and memory stays.
The device is unlinked afterwards (continuing as guest there makes a fresh guest).
Errors: `409 not_a_guest`, `409 email_taken`, `409 google_taken`, `422 google_*`.

### `POST /auth/link/google`

Signed in with email/password (not a guest). Body `{ "credential": "<Google ID token>" }`, verified
exactly like `/auth/google`. Links that Google account to the **current** account (keeps its own
email and password; Google's email is stored alongside). Returns `{ "user" }`. Afterwards Sign in
with Google opens this same account. Errors: `409 google_taken` (linked to another user),
`409 google_already_linked` (a different Google account is already linked), `400 use_guest_upgrade`,
`422 google_*`, `503 google_not_configured`.

### Google message gate

Every account **without** Google linked — guests and email/password accounts alike — may send
`GUEST_MESSAGE_LIMIT` messages in its lifetime (default **1**: one message, one reply), counted on
the account itself (survives new chats and data wipes). The next send, regenerate, call start or
spoken call turn gets `403 google_login_required`. Linking Google (`/auth/guest/upgrade/google` for
guests, `/auth/link/google` for everyone else) lifts the limit for good. `user` objects carry
`freeMessagesLeft` (number, or `null` = unlimited) and `needsGoogle` (boolean) so the composer can
show the card before the user types.

### `POST /auth/google`

Sign in with Google (Google Identity Services, ID-token flow). Body `{ "credential": "<ID token>" }`.
The server verifies the RS256 signature against Google's JWKS, `aud == GOOGLE_CLIENT_ID`,
`iss` = accounts.google.com and expiry. Finds the account by Google id; otherwise links an
existing account with the same email **only if** `email_verified`; otherwise creates one.
Returns `{ token, user }`. Errors: `503 google_not_configured`, `422 google_token_invalid`,
`422 google_email_unverified`. The frontend hides the Google button when
`VITE_GOOGLE_CLIENT_ID` is unset.

### `POST /auth/signup`

```json
// request
{ "name": "Bhavesh", "email": "you@example.com", "password": "at-least-10-chars" }

// 201
{ "token": "eyJhbGciOi…", "user": { "id": "usr_1", "name": "Bhavesh", "email": "you@example.com", "avatarUrl": null } }
```

Errors: `409 email_taken`, `400 validation` (missing field, bad email, password shorter than 10 characters).

### `POST /auth/login`

```json
// request
{ "email": "you@example.com", "password": "…" }

// 200
{
  "token": "eyJhbGciOi…",
  "user": { "id": "usr_1", "name": "Bhavesh", "email": "you@example.com", "avatarUrl": null }
}
```

Wrong credentials should return `401 unauthorized`. Each login creates a Session
(see `GET /me/sessions`).

### `POST /auth/logout`

Invalidates the current session server side. `204`. The frontend clears its token either way.

### `GET /me`

Returns the signed-in **User**.

### Admin analytics (`/admin/stats`, `/admin/users`, `/admin/activity`, `/admin/export.csv`)

Served by this API (not the laptop controller), so they work while the laptop is off. Admins
only (`ADMIN_EMAILS`); `401` without a token, `403 forbidden` for everyone else (guests too).

| Method | Path | Query | Response |
| --- | --- | --- | --- |
| GET | `/admin/stats` | `days=7\|30\|90` (default 30) | `{ totals: { users, guests, google, emailOnly }, newUsers: { today, week, month }, active: { last24h, last7d, last30d }, daily: [{ date, signups, logins }], days, monthly: [{ month, signups, guests }] (last 12), retentionDays, generatedAt, inboxOpen }` (`inboxOpen` = open support items, see [Support](#support)) |
| GET | `/admin/users` | `page, limit (≤100), q (name/email), type=guest\|google\|email` | `{ items: [AdminUser], page, limit, total, pages }`, newest first |
| GET | `/admin/users/:id` | | `{ user: AdminUser, activity: [Activity] }` (newest first, up to 100) · `404` |
| GET | `/admin/activity` | `page, limit (≤200), type, from, to (ISO or YYYY-MM-DD, inclusive day), userId` | `{ items: [Activity], page, limit, total, pages }`, newest first |
| GET | `/admin/export.csv` | | `text/csv` attachment: every user, then the 12-month signups table. Cells starting with `= + - @` are prefixed with `'` (no spreadsheet formulas). |

`AdminUser`: `{ id, name, email (null for guests), googleEmail, avatarUrl, type, createdAt,
lastLoginAt, lastActiveAt, loginCount, messageCount, huntCount }`.
`Activity`: `{ id, userId, userName, type, method, device, meta, at }` where `type` is one of
`signup, login, logout, guest_created, guest_upgraded, google_linked, message_sent,
hunt_started, hunt_finished, settings_changed`, `method` is `email|google|guest` (sign-ins),
`device` is a coarse label such as `"Chrome on Android"`, and `meta` holds only small
non-content facts (`chatId`, `via: chat|voice|link|guest_upgrade`, hunt `outcome`, the
*names* of changed settings). **No message or chat contents, no secrets, no IP addresses.**
Events are deleted automatically after `ACTIVITY_RETENTION_DAYS` (default 365, Mongo TTL).
The per-user counters live on the account and start counting from the release that added
them (older accounts start at 0).

### `POST /admin/control-token`
Admins only (account email listed in the server's `ADMIN_EMAILS`; empty = no admins). `GET /me`
carries `isAdmin: boolean`. Returns `{ token, expiresAt }`: a control token for the laptop
controller (`VITE_CONTROL_URL`), not usable against this API. Non-admins and guests get 403.
See `controller/README.md`.

### `PATCH /me`

Partial update of the profile: `{ "name"?: string, "email"?: string }`. Returns the updated User.
Errors: `400 validation`, `409 email_taken`.

### `POST /me/avatar`

`multipart/form-data` with a single `avatar` field (an image). Returns the updated User
with the new `avatarUrl`. Errors: `400 validation` (not an image), `413 file_too_large`.

### `POST /me/password`

```json
{ "currentPassword": "…", "newPassword": "at-least-10-chars" }
```

`currentPassword` may be omitted only when the account has no password yet (`hasPassword: false`).

`204`. Errors: `400 validation`, `403 wrong_password`. **Never answer `401` here**: `401`
means the session expired, and the client would log the user out.

### `GET /me/sessions`

```json
{
  "items": [
    { "id": "ses_1", "device": "Chrome on Windows", "location": "Jaipur, IN", "lastActiveAt": "2026-12-01T17:20:00.000Z", "current": true },
    { "id": "ses_2", "device": "Safari on iPhone", "location": null, "lastActiveAt": "2026-11-29T08:00:00.000Z", "current": false }
  ]
}
```

`location` is `null` when unknown. Exactly one item has `current: true`.

### `DELETE /me/sessions/:id`

Signs that session out. `204`.

### `POST /me/sessions/revoke-others`

Signs out every session except the current one. `204`.

### `GET /me/usage`

```json
{
  "period": { "start": "2026-12-01T00:00:00.000Z", "end": "2026-12-31T23:59:59.999Z" },
  "hunts": { "used": 12, "limit": null },
  "messages": { "used": 340, "limit": 2000 },
  "credits": { "used": 150, "balance": 850 },
  "storage": { "usedBytes": 52428800, "limitBytes": 1073741824 }
}
```

`period.end` and any `limit` may be `null` (no end / unlimited). `hunts` counts chats.

---

## Chats and messages

### Chat object

```json
{
  "id": "chat_123",
  "title": "Recon on example.com",
  "preview": "Found 14 subdomains",
  "createdAt": "2026-12-01T10:00:00.000Z",
  "updatedAt": "2026-12-01T10:02:00.000Z",
  "status": "idle",
  "running": false,
  "lastSeq": 41
}
```

`status` is `"idle"`, `"running"` or `"failed"`; `running` is `true` while a server
job for this hunt is active (the sidebar shows a live dot). `lastSeq` is the highest
event sequence number already reflected in `GET /chats/:id/messages`; the client
resumes the live stream from it (see [Hunts run on the server](#hunts-run-on-the-server)).

`title` may be `""` for a brand-new chat. The server should set it from the first
user message, or with a short LLM-generated title, and return it in the `done` event.
`preview` is a short plain-text snippet of the last reply. The UI calls these "Hunts".

### Message object

```json
{
  "id": "msg_456",
  "role": "user",
  "content": "Start recon on example.com",
  "attachments": [
    { "id": "file_9", "name": "scope.pdf", "size": 52011, "mimeType": "application/pdf", "url": "https://…" }
  ],
  "feedback": null,
  "reactions": { "user": null, "agent": null },
  "createdAt": "2026-12-01T10:00:00.000Z"
}
```

- `role` is `"user"` or `"assistant"`.
- `content` is Markdown. The UI renders headings, **bold**, *italic*, `inline code`,
  fenced code blocks, lists and `http(s)`/`mailto` links. Raw HTML is shown as text, never executed.
- `feedback` is `"up"`, `"down"` or `null`, and only applies to assistant messages.
- `reactions` is always present: `{ user: emoji|null, agent: emoji|null }`, one reaction per
  side. `user` is the user's reaction to an **assistant** message; `agent` is B0SS's reaction
  to a **user** message. Allowed emoji (server constant `REACTION_EMOJI`):
  `👍 ❤️ 😂 😮 🙏 🔥 👀 ✅`.
- `attachments` is optional. On user messages they are Library uploads
  (`{ id, name, size, mimeType, url }`). On B0SS's replies they are files the
  agent wrote or shared in its workspace during that turn:
  `{ path, name, mimeType, kind, size }` — `path` is workspace-relative (never
  a server path); open it with `GET /workspace/content?path=`.
- `replyTo` is present only on a message that replies to another one:
  `{ "messageId": "msg_123", "role": "assistant"|"user", "snippet": "…" }`. The server builds
  it from the stored message (one line, at most 160 characters, `…` when cut); the client
  never sends a snippet. It is returned by the messages list, the `user_message` hunt event and
  the `message_added` live-sync event, so every device shows the same quote.

### `GET /chats?cursor=&limit=`

Paged list of Chat objects, **most recently updated first**.

### `POST /chats`

```json
// request (title is optional)
{ "title": "Recon on example.com" }
// 201: Chat
```

The "New Hunt" screen creates the chat right before the first message is sent.

### `GET /chats/:chatId`

Returns the Chat, or `404 not_found` (the UI shows a "hunt doesn't exist" state).

### `PATCH /chats/:chatId`

`{ "title": "New name" }`. Returns the updated Chat.

### `DELETE /chats/:chatId`

Deletes the chat and its messages. `204`.

### `GET /chats/:chatId/messages?cursor=&limit=`

Messages page backwards from the newest:

- Without a cursor, return the **latest** `limit` messages.
- Every page's `items` are in **chronological order** (oldest first).
- `nextCursor` points to the **older** page. The UI shows "Load more" at the top while it isn't `null`.

### `POST /chats/:chatId/messages` (streaming)

Sends a user message and streams the assistant's reply.

```json
// request
{
  "content": "Start recon on example.com",
  "attachmentIds": ["file_9"],
  "editOf": "msg_456",
  "replyToId": "msg_123"
}
```

- `attachmentIds` are IDs returned by `POST /files`. Resolve them into `attachments` on the saved message.
- `replyToId` (optional) replies to that message (B0SS's or the user's own). It must be a
  message in **this** hunt (and, with `editOf`, one before the edited message), else `400
  validation` and nothing is saved. The saved message gets `replyTo` (see Message object), and
  B0SS gets one short line in front of the user's text for that turn:
  `[The user is replying to your earlier message: "<snippet>"]`. Also accepted by
  `POST /chats/:chatId/inputs` (a message typed while B0SS is replying).
- `editOf` (optional) means "the user edited this earlier message": delete that
  message **and everything after it**, then continue as a normal send.

The request has `Accept: text/event-stream`. Answer `200` with
`Content-Type: text/event-stream`. Validation and auth errors should come back as a
normal JSON error **before** the stream starts.

#### Stream events

Standard SSE framing: an optional `event:` line, a `data:` line with JSON, then a blank line.
The frontend reads the event type from `event:` or from a `type` field inside `data`,
so either is fine:

```
event: user_message
data: {"message":{"id":"msg_789","role":"user","content":"Start recon on example.com","attachments":[],"createdAt":"…"}}

event: status
data: {"state":"recon","label":"Running recon…"}

event: delta
data: {"text":"Found 14 "}

event: delta
data: {"text":"subdomains"}

event: status
data: {"state":"idle"}

event: done
data: {"message":{"id":"msg_790","role":"assistant","content":"Found 14 subdomains…","feedback":null,"createdAt":"…"},"chat":{"id":"chat_123","title":"Recon on example.com","preview":"Found 14 subdomains","createdAt":"…","updatedAt":"…"}}
```

| Event | Data | Meaning |
| --- | --- | --- |
| `user_message` | `{ message }` | The saved user message. It replaces the optimistic one, so send it first. |
| `status` | `{ state, label?, action? }` | Optional. What the assistant is doing right now. See below. |
| `delta` | `{ text }` | The next chunk of the reply. The UI appends chunks in order. |
| `tool` | `{ job }` | Optional. A sub-agent / tool job started or progressed. See [Jobs](#jobs). |
| `approval` | `{ approval }` | Optional. The agent paused for the user's decision. See [Approvals](#approvals). |
| `reaction` | `{ messageId, side: "agent", emoji }` | Optional. B0SS reacted to the user's message `messageId` (the one that started this turn). Show it on that bubble. |
| `done` | `{ message, chat }` | The final saved assistant message plus the updated chat (new title/preview/`updatedAt`). End the stream after this. |
| `error` | `{ error: { code, message } }` | Something failed mid-stream. The UI keeps the partial text and offers "Try again". |

#### `status` event

```
event: status
data: {"state":"thinking"|"searching"|"scanning"|"recon"|"writing"|"idle","label"?:string,"action"?:string}
```

- Optional, and may be sent **any number of times, at any point** in a reply stream.
- `state` is one of `thinking`, `searching`, `scanning`, `recon`, `writing`, `idle`.
- `label` is a **live title of the actual current step**, built by the server from the
  tool name and its key arguments (`backend/src/services/statusLabel.js`), e.g.
  `"Scanning ports on api.example.com"`, `"Reading HackerOne scope for acme"`,
  `"Writing report: IDOR in /orders"`, `"Searching CVE-2026-1234"`,
  `"Hunting on example.com"`. At most ~60 characters (longer is cut with `…`).
  Labels are **redacted** before they are sent: URL query strings, fragments and
  user:password parts are dropped; `key=value` pairs whose key looks secret
  (token, key, secret, password, auth, session, cookie…), `Bearer …` values,
  JWTs, `ghp_`/`sk-`/`AKIA`/`AIza` style keys and long random strings are
  replaced with `•••`. When `label` is missing the client shows a generic word
  (`"Working…"`).
- `action` (optional) names the tool or step (`nmap`, `web_search`, `write_report`,
  `memory_search`, `spawn_subagent`, `approval`, `vault`, `reply`, `done`, `error`…).
  The avatar uses it to pick the animation on its computer screen; `state` still
  picks the overall pose.
- When the reply finishes, send `status` with `state: "idle"`, or just send `done`
  (the client treats `done` and `error` as idle too).
- The client drives the **animated avatar** and the **status line** above the
  composer from this event.

**Every event carries `seq`.** Add an integer `seq` (per chat, strictly increasing) to
each event's `data`, e.g. `{"seq":42,"text":"Found 14 "}`. The client keeps the highest
one it saw and uses it to resume.

**Closing the connection is NOT a cancel.** Hunts keep running server-side when the
user navigates away or closes the tab: on disconnect, keep working and keep recording
events. The Stop button calls [`POST /chats/:id/cancel`](#post-chatschatidcancel) first,
then closes the stream.

Keep-alive comments (`: ping`) are ignored by the client and are welcome on slow models.

### `POST /chats/:chatId/messages/:messageId/regenerate` (streaming)

`messageId` is an assistant message. Delete it (and anything after it) and stream a
new reply to the user message before it. Body `{}`. Same events as above (including
`status`), without `user_message`.

### `PUT /chats/:chatId/messages/:messageId/feedback`

```json
{ "value": "up" }   // "up" | "down" | null (cleared)
```

Answer `200 { "ok": true }` or `204`.

### `PUT /chats/:chatId/messages/:messageId/reaction`

```json
{ "emoji": "🔥" }   // one of 👍 ❤️ 😂 😮 🙏 🔥 👀 ✅, or null to clear
// 200
{ "ok": true, "reactions": { "user": "🔥", "agent": null } }
```

- Body is strict: only `emoji`. One reaction per side: a new emoji replaces the old one.
- Only on **assistant** messages. Reacting to a user message, an emoji outside the set or
  an extra field → `400 validation` (the API's usual validation status, see Conventions).
  Unknown chat/message → `404 not_found`.
- The user's other devices get a `message_reaction` [live-sync](#live-sync-get-eventsstreamafterseq) event.
- Setting a reaction queues a one-line note for B0SS's **next** turn in this hunt
  (`The user reacted 🔥 to your earlier message: "<first 80 chars>".`), consumed once, so it
  may acknowledge it briefly. No extra AI call is made for the reaction itself.

**B0SS's reactions.** The agent has a `react_to_message` tool it uses rarely (thanks, a win,
a clear joke), at most once per turn, on the user message that started the turn. It arrives
as the hunt `reaction` event and a `message_reaction` live-sync event, and is saved in that
message's `reactions.agent`. It does **not** produce a `status` step or a `tool` chip.

---

## Voice calls

The call screen streams microphone audio to the server and plays back the assistant's audio.

### `POST /calls`

```json
// request
{ "voiceId": "kokoro:hf_alpha" }   // the user's settings.voiceId; null = server default

// 201
{ "callId": "call_42", "socketUrl": "wss://api.hackwithai.xyz/v1/voice" }
```

`voiceId` is the prefixed ID from `settings.voiceId` (see [voices](#get-voices)). The
client sends it when the call starts. For a `device:…` voice the server should still
start the call and pick its default server voice (device voices can't speak server audio).
`socketUrl` is optional. Without it the client uses `VITE_VOICE_WS_URL`, or
`VITE_API_BASE_URL` with `http` swapped for `ws` plus `/voice`.

### WebSocket `GET {socketUrl}?callId=call_42`

The token is **not** in the URL (URLs are logged by proxies and servers). The first
client frame is `{"type":"auth","token":"<token>"}`. Verify it, check that the call
belongs to the user, and close with code `4401` if either fails. Ignore every other
frame until auth succeeds; close the socket if no auth frame arrives within 5 seconds.

**Client → server**

| Frame | Meaning |
| --- | --- |
| `{"type":"auth","token":"…"}` | Always the first frame. See above. |
| binary | Microphone audio: `audio/webm;codecs=opus` chunks from `MediaRecorder`, one every 250 ms |
| `{"type":"mute","muted":true}` | The user muted or unmuted. Audio pauses while muted (and the idle timer pauses). |
| `{"type":"text","text":"…"}` | A typed / on-device-recognised utterance, handled like speech. |
| `{"type":"end"}` | The user hung up. Close the socket. |

**Server → client** (JSON text frames)

| Frame | Meaning |
| --- | --- |
| `{"type":"state","state":"listening"}` | One of `connecting`, `listening`, `thinking`, `speaking`, `ended`. Drives the animated avatar (the same one the chat `status` event drives) and the status text. |
| `{"type":"status","state":"scanning","label":"Scanning target…"}` | Optional. Same `state`/`label` meaning as the chat [`status` event](#status-event), for work done during a call. |
| `{"type":"caption","role":"assistant","text":"Hi! Bolo…","final":true}` | Live caption. `role` can also be `"user"` for transcripts, which the UI currently ignores. |
| `{"type":"audio","data":"<base64>","mimeType":"audio/mpeg"}` | A playable chunk of assistant speech. Chunks are queued and played in order; the avatar lip-sync analyses this audio. |
| `{"type":"card","card":{…}}` | A Connect / Secure Vault card (same shape as in chat) when the caller asks for something that isn't connected yet. |
| `{"type":"mute","muted":true}` | The caller said "mute me": the client mutes its mic exactly like the Mute button. |
| `{"type":"end_call","reason":"user"\|"idle"}` | B0SS ended the call itself, after speaking a short goodbye: the caller said "call kaat de", "call cut karo", "call end karo", "hang up", "bye"… (`reason: "user"`), or nobody spoke (`"idle"`, see below). The server then closes the socket with code 1000. The client handles it like its own End button (stop mic and audio, leave the call screen, keep the transcript); for `idle` it shows "Call ended (no activity)" under the composer. |
| `{"type":"error","error":{"code":"…","message":"…"}}` | The UI shows "the call could not connect". `google_login_required` shows the Continue-with-Google card instead. |

When the socket closes (or a `state: "ended"` frame arrives), the UI shows "Call ended".

**Idle auto-hang-up.** A per-call silence timer starts when B0SS finishes speaking. After
`CALL_IDLE_PROMPT_SEC` (default 45) with no speech from the caller, B0SS asks once, in the
caller's language, whether there is anything else ("Kuch aur batana hai? Nahi to main call
kaat dunga."). If there is still nothing for `CALL_IDLE_HANGUP_SEC` (default 15), it says bye
and sends `end_call` with `reason: "idle"`. Any speech resets the timer. The timer is paused
while B0SS is speaking, while a tool or hunt step runs, and while the caller is muted. Users can
turn this off in Settings → Voice (`callAutoHangup`, default on).

**Language.** The website UI is always English. B0SS's chat and call replies use the language
and script the user is speaking or writing in right now (Hindi → Hindi, Hinglish → Hinglish,
English → English…), switching when the user switches; the call turn detects it per utterance
and picks a matching TTS voice (e.g. a Hindi voice for Devanagari).

### `POST /calls/:callId/end`

Called on hang-up, after the socket is closed, for bookkeeping (duration, transcript). `204`.

---

## Goals

### Goal object

```json
{
  "id": "goal_1",
  "title": "First valid report on HackerOne",
  "status": "on-track",
  "progress": 62,
  "nextStep": "Finish recon on the in-scope wildcard",
  "dueDate": "2026-12-15T00:00:00.000Z",
  "createdAt": "2026-11-01T09:00:00.000Z"
}
```

`status` is one of `on-track`, `needs-attention` or `done`. `progress` is 0 to 100.
`dueDate` and `nextStep` may be `null` or empty.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/goals` | | `{ items: Goal[] }` |
| POST | `/goals` | `{ title, nextStep?, dueDate? }` | `201` Goal (server sets `status: "on-track"`, `progress: 0`) |
| PATCH | `/goals/:goalId` | any of `title, nextStep, dueDate, status, progress` | Goal |
| DELETE | `/goals/:goalId` | | `204` |

---

## Feed

### FeedPost object

```json
{
  "id": "post_1",
  "tag": "For your hunts",
  "title": "A new SSRF bypass pattern worth testing",
  "body": "A quick look at…",
  "readMinutes": 3,
  "publishedAt": "2026-12-01T08:00:00.000Z"
}
```

`GET /feed?cursor=&limit=` returns a paged list, newest first.

"Ask about this" doesn't call the API; it opens a new hunt with a prefilled question.

---

## Files (Library)

### File object

```json
{
  "id": "file_1",
  "name": "Recon notes.pdf",
  "kind": "pdf",
  "mimeType": "application/pdf",
  "size": 2516582,
  "url": "https://cdn.example.com/files/file_1.pdf",
  "updatedAt": "2026-12-01T14:00:00.000Z"
}
```

`source` is `"user"` (uploaded) or `"agent"` (a file the agent produced in its
workspace and shared, shown with a "From B0SS" tag). `url` is optional and no longer
used for downloads; see `GET /files/:id/download`.

`kind` sets the badge colour. It's one of `pdf`, `doc`, `sheet`, `slides`, `video`,
`image`, `audio` or `other`; derive it from the MIME type. `url` should be a link the
browser can open (a signed URL is fine); `null` hides the link.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/files?q=&cursor=&limit=` | Paged, newest first. `q` is a case-insensitive name search (the UI debounces it). |
| POST | `/files` | `multipart/form-data` with a single `file` field. Returns `201` File. The UI shows upload progress. |
| GET | `/files/:fileId/download` | `{ "url": "https://…signed…", "expiresAt": "…" }`. A short-lived (≤ 5 min) signed URL, created per click, with `Content-Disposition: attachment`. Must be `https:` (or same origin). |
| DELETE | `/files/:fileId` | `204` |
| GET | `/workspace/files?path=&cursor=&limit=` | Library -> All files: one folder of the agent's workspace. `{ path, breadcrumbs: [{ name, path }], items: [{ name, label?, path, type: "dir"\|"file", size, updatedAt, kind?, mimeType?, previewable? }], total, nextCursor }`. Folders first. `label` = the Library name of an upload. `..`, absolute, hidden (`.x`) and symlinked paths answer `400`/`404`. |
| GET | `/workspace/download?path=` | `{ url, expiresAt }`, a ≤ 5 min signed link (`/workspace-files/:userId/:base64urlPath`). |
| GET | `/workspace/preview?path=` | `{ path, name, mimeType, text, truncated }` for text files. |
| GET | `/workspace/content?path=&limit=` | Raw bytes of one of your workspace files (bearer session; the in-chat file viewer). `limit` = first N bytes only. Always `Content-Disposition: attachment`, `nosniff`, sandbox CSP; HTML/SVG go out as `text/plain` / octet-stream. 400 bad path, 404 not found (incl. another user's path), 413 over 25 MB without `limit`. |

The chat composer uploads attachments through the same `POST /files` before
sending, then passes the IDs as `attachmentIds`.

---

## Spaces

### Space object

```json
{
  "id": "space_1",
  "name": "Subdomain tracker",
  "description": "Watches targets for new subdomains.",
  "accent": "#ff7a59",
  "url": null,
  "createdAt": "2026-11-26T10:00:00.000Z"
}
```

`accent` is any CSS colour and tints the card. `url` is where the finished mini-app
lives; while it's `null` the card shows as "being built" and isn't clickable.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/spaces` | | `{ items: Space[] }` |
| POST | `/spaces` | `{ name, description }` | `201` Space |

---

## Settings

Per-user preferences, separate from the profile. This is the full object with its defaults
(what `GET /settings` returns for a new user):

```json
{
  "theme": "system",
  "colorTheme": "default",
  "fontSize": "default",
  "assistantName": "B0SS",
  "replyLanguage": "en",
  "voiceId": null,
  "speakingStyle": "balanced",
  "assistantAvatar": "hacker",
  "notifications": true,
  "proactiveTips": true,
  "improveModels": false,
  "sidebarWidth": 256,
  "sidebarCollapsed": false
}
```

| Field | Values | Default |
| --- | --- | --- |
| `theme` | `"light"`, `"dark"`, `"system"` (follow the device) | `"system"` |
| `colorTheme` | `"default"`, `"blue"`, `"purple"`, `"green"`, `"orange"`, `"pink"`, `"mono"`, `"hacker"`, `"midnight"` | `"default"` |
| `fontSize` | `"small"`, `"default"`, `"large"` | `"default"` |
| `assistantName` | string, max 40 characters | `"B0SS"` |
| `replyLanguage` | `"en"`, `"hi"`, `"hinglish"` | `"en"` |
| `voiceId` | a prefixed voice ID (`"kokoro:…"`, `"piper:…"`, `"device:…"`, see [voices](#get-voices)), or `null` for the default | `null` |
| `speakingStyle` | `"concise"`, `"balanced"`, `"detailed"` | `"balanced"` |
| `assistantAvatar` | avatar ID (string) | `"hacker"` |
| `notifications`, `proactiveTips` | boolean | `true` |
| `improveModels` | boolean (Data controls → "Improve the models") | `false` |
| `sidebarWidth` | integer, 220 to 380 (pixels) | `256` |
| `sidebarCollapsed` | boolean | `false` |

`voiceId` is persisted per user and is what the call screen sends in `POST /calls`.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/settings` | Return the defaults above for a new user (merged with anything saved). Don't 404. |
| PATCH | `/settings` | Partial update: send only the fields that changed. Returns the full settings. Validate enums and ranges and answer `400 validation` (with `details.field`) on a bad value. The UI batches changes and sends them about 400 ms after the last edit. |

---

## Suggestions, voices and TTS

### `GET /suggestions`

Bug-bounty starter prompts for the empty "New Hunt" screen. Four short strings work best.

```json
{ "items": ["Run recon on a target", "Check a URL for common vulns", "Summarise a program's scope", "Draft a report from my notes"] }
```

### `GET /voices`

The server's text-to-speech voices. The backend ships with **free, open-source, self-hosted
engines: Kokoro and Piper**, including `hi_IN` and `en_IN` voices. Paid providers are listed
only if the server has them configured. Only official or self-hosted engines; no unofficial endpoints.

```json
{
  "items": [
    {
      "id": "kokoro:hf_alpha",
      "name": "Alpha",
      "provider": "kokoro",
      "source": "open-source",
      "gender": "female",
      "language": "hi",
      "locale": "hi-IN",
      "accent": "Indian",
      "tags": ["calm", "warm"],
      "hinglishCapable": true,
      "previewUrl": "https://api.hackwithai.xyz/v1/voices/kokoro:hf_alpha/preview.mp3"
    },
    {
      "id": "piper:hi_IN-pratham-medium",
      "name": "Pratham",
      "provider": "piper",
      "source": "open-source",
      "gender": "male",
      "language": "hi",
      "locale": "hi-IN",
      "accent": null,
      "tags": ["deep"],
      "hinglishCapable": false,
      "previewUrl": null
    }
  ],
  "ttsAvailable": true
}
```

| Field | Values |
| --- | --- |
| `id` | Provider-prefixed, e.g. `"kokoro:hf_alpha"`, `"piper:hi_IN-pratham-medium"` |
| `name` | Display name |
| `provider` | `"kokoro"` or `"piper"` (or a configured paid provider) |
| `source` | `"open-source"` for server voices |
| `gender` | `"male"`, `"female"` or `null` |
| `language` | BCP-47 base language, e.g. `"hi"`, `"en"` |
| `locale` | e.g. `"hi-IN"`, `"en-IN"`, `"en-US"` |
| `accent` | e.g. `"Indian"`, `"US"`, `"British"`, or `null` |
| `tags` | Tone words such as `"calm"`, `"energetic"`, `"deep"` |
| `hinglishCapable` | Whether the voice reads mixed Hindi/English well |
| `previewUrl` | A short audio sample URL, or `null` (the client then previews through `POST /tts`) |

If no TTS engine is configured, return `{ "items": [], "ttsAvailable": false }`. **Never
invent placeholder voices.**

**Device voices.** The client merges this list with the browser's Web Speech API
(`speechSynthesis`) voices, shown under "Device voices" with IDs `"device:<voiceURI>"` and
`source: "device"`. When `ttsAvailable` is `false` they are the only voices. `settings.voiceId`
stores whichever prefixed ID the user picked (`"device:…"`, `"kokoro:…"`, `"piper:…"`).
With no `voiceId` set, the first server voice is the default.

### `POST /tts`

```json
{ "voiceId": "kokoro:hf_alpha", "text": "Namaste! Main B0SS hoon." }
```

`text` is at most 1,000 characters. Answers `200` with the audio as the body
(`audio/mpeg`, or `audio/wav`), with `Content-Type` set to match; streaming it is fine.
Used for voice previews in Settings → Voice & Avatar and for reading replies aloud. The
avatar lip-sync analyses this audio. `device:…` voices never reach this endpoint (the
browser speaks them).

Errors: `503 tts_unavailable` (no engine configured), `404 not_found` (unknown voice), `400 validation`.

---

## Armory

Armory links the user's **bug bounty platform** accounts so B0SS can read their programs,
scope and reports. Linking uses the platform's **official API tokens only**; the UI never
asks for a platform password.

### Platform object

```json
{
  "id": "hackerone",
  "name": "HackerOne",
  "description": "Read your programs, scope and reports.",
  "website": "https://hackerone.com",
  "availability": "available",
  "tokenUrl": "https://hackerone.com/settings/api_token/edit",
  "credentialFields": [
    { "key": "username", "label": "API token identifier", "type": "text", "placeholder": "your-identifier" },
    { "key": "token", "label": "API token", "type": "secret", "hint": "Create it under Settings → API token" }
  ],
  "status": "connected",
  "account": { "handle": "bhavesh189" },
  "maskedKey": "••••7f3a",
  "connectedAt": "2026-12-01T17:00:00.000Z",
  "lastSyncedAt": "2026-12-01T17:05:00.000Z",
  "lastError": null,
  "counts": { "programs": 42, "reports": 7 }
}
```

| Field | Values |
| --- | --- |
| `id` | `"hackerone"`, `"bugcrowd"`, `"intigriti"`, `"yeswehack"` |
| `availability` | `"available"` or `"coming_soon"` (Intigriti and YesWeHack for now) |
| `tokenUrl` | Where the user creates a token, or `null` |
| `credentialFields` | `[{ key, label, type: "text" \| "secret", placeholder?, hint? }]`. The connect dialog renders exactly these. |
| `status` | `"connected"`, `"disconnected"` or `"error"` |
| `account` | `{ handle }` or `null` |
| `maskedKey` | A masked hint such as `"••••7f3a"`, or `null`. **Only ever a masked hint, never the key.** |
| `connectedAt`, `lastSyncedAt` | Date or `null` |
| `lastError` | `{ code, message }` or `null` |
| `counts` | `{ programs, reports }` or `null` |

**HackerOne.** `credentialFields`: `username` = "API token identifier" (`text`) and
`token` = "API token" (`secret`). The server calls `https://api.hackerone.com/v1` with
HTTP Basic auth, `identifier:token`. Tokens are created at
`https://hackerone.com/settings/api_token/edit`.

**Bugcrowd.** `credentialFields`: `token` = "API token" (`secret`), in the format
`username:secret`. The server sends `Authorization: Token <username>:<secret>` to the Hacker
API at `https://hacker-api.bugcrowd.com/v1`. Tokens are created at
`https://bugcrowd.com/settings/api_credentials`. Docs:
`https://docs.bugcrowd.com/hacker-api/authentication/`.

### Endpoints

| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/armory/platforms` | | `{ items: Platform[] }` (all four, including `coming_soon`) |
| POST | `/armory/platforms/:platform/connect` | `{ credentials: { ...fields } }` | `200` Platform |
| POST | `/armory/platforms/:platform/test` | `{}` | `200` Platform |
| DELETE | `/armory/platforms/:platform` | | `204` |
| GET | `/armory/programs?platform=&cursor=&limit=` | | `{ items: Program[], nextCursor }` |
| GET | `/armory/programs/:id` | | Program + `scopes` |
| GET | `/armory/reports?platform=&cursor=&limit=` | | `{ items: Report[], nextCursor }` |
| GET | `/armory/reports/:id` | | Report (+ optional `summary`) |

**`POST /armory/platforms/:platform/connect`.** `credentials` holds one value per
`credentialFields[].key`. The server **verifies the credentials against the platform
first** and only stores them if the platform accepts them. Errors:

- `400 validation`: a required field is missing (`details.field` = the key)
- `409 not_available`: the platform is `coming_soon`
- `422 platform_unauthorized`: the platform rejected the credentials. The client shows
  this inline in the dialog and must **not** log out, so **never use `401` here**.
- `502 platform_unreachable`: the platform couldn't be reached

**`POST /armory/platforms/:platform/test`** re-checks the stored token and updates
`lastSyncedAt` / `lastError` (and `status`). Errors: `409 not_connected`, `422 platform_unauthorized`.

**`DELETE /armory/platforms/:platform`** deletes the stored credentials **and** the synced
programs and reports for that platform.

`platform` in the list queries is optional; without it, return all linked platforms.

### Program object

```json
{
  "id": "prg_1",
  "platform": "hackerone",
  "handle": "example",
  "name": "Example Inc.",
  "url": "https://hackerone.com/example",
  "state": "public",
  "submissionState": "open",
  "offersBounties": true,
  "bountyRange": { "min": 5000, "max": 500000, "currency": "USD" },
  "scopeCounts": { "inScope": 12, "outOfScope": 3 },
  "updatedAt": "2026-12-01T12:00:00.000Z"
}
```

`state` is `"public"` or `"private"`. `submissionState` is `"open"`, `"paused"` or `"closed"`.
`bountyRange` is `{ min, max, currency }` (minor units) or `null`.

`GET /armory/programs/:id` returns the Program plus:

```json
{
  "scopes": [
    {
      "id": "scp_1",
      "assetType": "wildcard",
      "identifier": "*.example.com",
      "inScope": true,
      "eligibleForBounty": true,
      "maxSeverity": "critical",
      "instruction": "No DoS. Use your @wearehackerone.com alias."
    }
  ]
}
```

`assetType` is one of `url`, `wildcard`, `cidr`, `api`, `android`, `ios`, `source_code`,
`hardware`, `other`. `maxSeverity` is one of `none`, `low`, `medium`, `high`, `critical`.

### Report object

```json
{
  "id": "rep_1",
  "platform": "hackerone",
  "programId": "prg_1",
  "programName": "Example Inc.",
  "title": "Stored XSS in profile bio",
  "state": "triaged",
  "severity": "high",
  "bounty": { "amount": 75000, "currency": "USD" },
  "url": "https://hackerone.com/reports/123",
  "submittedAt": "2026-11-20T10:00:00.000Z",
  "updatedAt": "2026-11-28T10:00:00.000Z"
}
```

`state` is one of `new`, `triaged`, `needs-more-info`, `resolved`, `duplicate`,
`informative`, `not-applicable`, `spam`. `severity` is one of `none`, `low`, `medium`,
`high`, `critical`. `bounty` and `url` may be `null`. `GET /armory/reports/:id` may add a
`summary` string.

### Security requirements

- Credentials are accepted **only** in the `connect` request body, and only over HTTPS.
- They are **encrypted at rest** (for example AES-256-GCM, with the key from env or a KMS)
  and are **never returned, logged, or included in error messages**.
- Only `maskedKey` is ever returned to the client.
- The UI never asks for platform passwords; official API tokens only.
- Use is **read-only**: programs, scope and reports. B0SS never submits or edits anything
  on a platform through Armory.

---

## Connectors

Other apps B0SS can use. Bug bounty platforms appear in the catalog too, but are linked through Armory.

### Connector object

```json
{
  "id": "github",
  "name": "GitHub",
  "category": "Developer",
  "kind": "oauth",
  "availability": "available",
  "description": "Read repositories and open issues from hunts.",
  "status": "connected",
  "account": "Bhavesh189",
  "connectedAt": "2026-12-01T17:00:00.000Z"
}
```

| Field | Values |
| --- | --- |
| `id` | `hackerone`, `bugcrowd`, `github`, `gmail`, `google_calendar`, `google_drive`, `slack`, `notion` |
| `kind` | `"oauth"`, or `"armory"` for `hackerone` and `bugcrowd` (the UI routes those to Armory) |
| `availability` | `"available"` or `"coming_soon"` |
| `status` | `"connected"`, `"disconnected"` or `"error"` |
| `account` | account label (string) or `null` |
| `connectedAt` | Date or `null` |

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/connectors` | | `{ items: Connector[] }` |
| POST | `/connectors/:id/connect` | `{ redirectUri }` | `{ authUrl }` for OAuth, or a Connector when no consent step is needed |
| GET | `/connectors/:id/callback` | (OAuth provider redirect) | Redirect to `redirectUri?connector=:id&status=connected\|error` |
| DELETE | `/connectors/:id` | | `204` (revokes the provider token) |

For OAuth the client opens `authUrl`. The server handles the provider callback at
`GET /connectors/:id/callback`, stores the token (encrypted), and then redirects the
browser to `redirectUri?connector=:id&status=connected` (or `status=error`).
`POST /connectors/:id/connect` errors: `409 not_available`.

---

## Wallet

Top-up only. There are no withdrawals.

### `GET /wallet`

```json
{
  "balance": { "amount": 49900, "currency": "INR" },
  "credits": 850,
  "paymentsAvailable": true,
  "packs": [
    { "id": "pack_small", "credits": 500, "price": { "amount": 49900, "currency": "INR" } },
    { "id": "pack_pro", "credits": 2500, "price": { "amount": 199900, "currency": "INR" }, "badge": "Best value" }
  ],
  "minCustomAmount": 10000
}
```

Amounts are in minor units (paise). `badge` is optional. `minCustomAmount` is the minimum for a custom top-up.

### `POST /wallet/topups`

```json
// request
{ "packId": "starter", "region": "IN" }

// 201 — a UPI order (no gateway)
{ "topupId": "…", "orderRef": "B0SS-AB12CD34", "status": "awaiting_payment",
  "amount": { "amount": 9900, "currency": "INR" }, "tokens": 250000,
  "upiId": "6376417976@ibl", "payeeName": "B0SS",
  "upiLink": "upi://pay?pa=6376417976@ibl&pn=B0SS&am=99.00&cu=INR&tn=B0SS-AB12CD34" }
```

Errors: `403 region_unavailable` (payments are India-only for now), `403 test_mode`,
`503 payments_unavailable` (`PAYMENT_PROVIDER=off`), `400 validation` (unknown pack).

### `POST /wallet/topups/:topupId/submit`

`{ "utr": "123456789012" }` (12 digits, spaces ignored) → `{ status: "pending_review", message }`.
`409 duplicate_utr`, `409 already_submitted`. **The balance only changes when an admin
approves the payment** (`POST /admin/payments/:id/approve`; `…/reject {note?}`;
`GET /admin/payments?status=pending|approved|rejected|all`). Never from the client.

### `GET /wallet/transactions?cursor=&limit=`

```json
{
  "items": [
    { "id": "txn_1", "type": "topup", "description": "500 credits", "amount": { "amount": 49900, "currency": "INR" }, "credits": 500, "status": "succeeded", "createdAt": "…" },
    { "id": "txn_2", "type": "usage", "description": "Hunt: Recon on example.com", "amount": null, "credits": -20, "status": "succeeded", "createdAt": "…" }
  ],
  "nextCursor": null
}
```

`type` is `"topup"`, `"usage"` or `"refund"`. `amount` is `{ amount, currency }` or `null`.
`status` is `"pending"`, `"succeeded"` or `"failed"`. Newest first.

---

## Permissions

### `GET /permissions`

```json
{
  "toggles": {
    "autoRunHunts": false,
    "useConnectors": true,
    "sendEmails": false,
    "requireApproval": true,
    "activeScanning": false
  },
  "grants": [
    { "id": "grt_1", "label": "Read GitHub repositories", "connectorId": "github", "grantedAt": "2026-12-01T17:00:00.000Z" }
  ]
}
```

The toggle values above are the defaults for a new user. `connectorId` may be `null`.

- `activeScanning` applies **only to in-scope assets of linked programs** (from Armory).
- `requireApproval` means B0SS asks before any action that leaves the account.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/permissions` | | `{ toggles, grants }` |
| PATCH | `/permissions` | partial `toggles`, e.g. `{ "activeScanning": true }` | `{ toggles, grants }` |
| DELETE | `/permissions/grants/:id` | | `204` |

---

## Data controls

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/data/export` | `{}` | `202 { exportId, status: "pending" \| "ready", downloadUrl \| null }` |
| GET | `/data/export/:exportId` | | `{ exportId, status, downloadUrl }` |
| POST | `/data/import` | `multipart/form-data`, field `file` (a memory export JSON) | `{ imported: number }` |
| POST | `/data/reset` | `{ "confirmation": "RESET B0SS" }` | `204` |

**Export.** The client polls `GET /data/export/:exportId` until `status` is `"ready"`.
`downloadUrl` is a short-lived signed URL to a JSON or zip file.

**Reset** wipes chats, messages, goals, files, spaces, memory (and the learned profile),
Armory credentials and synced data, Secure Vault secrets, platform submissions, connector
tokens, permission grants, schedules, call transcripts, live-sync events and the user's
admin activity-log entries. It **keeps the account, settings, sessions, wallet history and
support tickets**. There is no account-deletion endpoint yet.
Errors: `400 validation` if `confirmation` isn't exactly `"RESET B0SS"`.

The "Improve the models" switch is `settings.improveModels` (`PATCH /settings`).

---

## Support

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/support/feedback` | `{ message, rating?: 1-5 }` | `201 { id }` |
| POST | `/support/issues` | `{ title, description, includeDiagnostics: boolean, diagnostics?: { userAgent, url, appVersion } }` | `201 { id }` |

`diagnostics` is only sent when `includeDiagnostics` is `true`.

### Admin support inbox

Every feedback and issue lands in the Admin panel's inbox with `status` `open` (then `read`,
`resolved`). Admins only (same guard as `/admin/stats`: `401` without a token, `403` for
everyone else).

| Method | Path | Query / body | Response |
| --- | --- | --- | --- |
| GET | `/admin/inbox` | `type=all\|feedback\|issue` (default all), `status=all\|open\|read\|resolved` (default all), `cursor`, `limit` (≤100, default 20) | `{ items: [InboxItem], nextCursor, counts: { open, read, resolved } }`, newest first |
| PATCH | `/admin/inbox/:type/:id` | `:type` = `feedback\|issue`; body `{ status }` (strict) | the updated `InboxItem` · `404 not_found` for an unknown id (or wrong type) · `400 validation` for a bad status |

```json
// InboxItem
{
  "id": "6750…",
  "type": "issue",              // "feedback" | "issue"
  "status": "open",             // "open" | "read" | "resolved"
  "createdAt": "…",
  "updatedAt": "…",             // moves when the status changes
  "user": { "id": "…", "name": "Riya", "email": "riya@example.com", "avatarUrl": null },  // null if the account is gone; email null for guests
  "title": "Search crashes",    // issues only, else null
  "message": "Ctrl+K blanks…",  // feedback message, or the issue description
  "rating": null,               // feedback only (1-5 or null)
  "diagnostics": { "userAgent": "…", "url": "…", "appVersion": "…" }  // issues with diagnostics only, else null
}
```

`counts` covers the selected `type` (ignores the `status` filter), so the tabs can show
badges. Overview's `/admin/stats` carries `inboxOpen` (open feedback + issues).

---

## Suggested MongoDB models

These map one-to-one onto the objects above. Expose `_id` as `id` (for example with
a `toJSON` transform) and keep `createdAt`/`updatedAt` with `{ timestamps: true }`.
Every user-owned collection has a `userId` and every query filters on it.

```js
// users
{
  _id: ObjectId,
  name: String,                 // required, max 60
  email: String,                // unique, lowercase
  passwordHash: String,         // bcrypt/argon2, never returned
  avatarUrl: String | null,
  createdAt: Date, updatedAt: Date,
}

// sessions: one per login; the JWT carries the session id (`sid`) so it can be revoked
{
  _id, userId: ObjectId,
  device: String,               // parsed from User-Agent
  location: String | null,      // optional, coarse (city, country)
  lastActiveAt: Date,
  revokedAt: Date | null,
  expiresAt: Date,
  createdAt: Date,
}
// index: { userId: 1, lastActiveAt: -1 }, { expiresAt: 1 } TTL

// settings: one document per user
{
  _id, userId: ObjectId,        // unique index
  theme: 'light' | 'dark' | 'system',             // default 'system'
  colorTheme: 'default' | 'blue' | 'purple' | 'green' | 'orange' | 'pink' | 'mono' | 'hacker' | 'midnight',
  fontSize: 'small' | 'default' | 'large',
  assistantName: String,        // default 'B0SS', max 40
  replyLanguage: 'en' | 'hi' | 'hinglish',        // default 'en'
  voiceId: String | null,       // prefixed: 'kokoro:…' | 'piper:…' | 'device:…'
  speakingStyle: 'concise' | 'balanced' | 'detailed',
  assistantAvatar: String,      // default 'hacker'
  notifications: Boolean, proactiveTips: Boolean, improveModels: Boolean,
  sidebarWidth: Number,         // 220-380, default 256
  sidebarCollapsed: Boolean,
  updatedAt: Date,
}

// chats ("Hunts" in the UI)
{
  _id, userId: ObjectId,
  title: String,                // '' until set
  preview: String,
  createdAt: Date, updatedAt: Date,   // bump updatedAt on every new message
}
// index: { userId: 1, updatedAt: -1 }

// messages
{
  _id, chatId: ObjectId, userId: ObjectId,
  role: 'user' | 'assistant',
  content: String,              // markdown, max 8000 for user messages
  attachmentIds: [ObjectId],    // populated into `attachments` in responses
  feedback: 'up' | 'down' | null,
  model: String,                // optional: which LLM produced it
  tokens: { prompt: Number, completion: Number },   // optional, for usage tracking
  createdAt: Date,
}
// index: { chatId: 1, createdAt: -1 }  (cursor = last _id or createdAt)

// files
{
  _id, userId: ObjectId,
  name: String, mimeType: String, kind: String, size: Number,
  storageKey: String,           // S3 / GCS / disk path; `url` is signed from this
  createdAt: Date, updatedAt: Date,
}
// index: { userId: 1, updatedAt: -1 }, text or collation index on name for `q`

// goals
{
  _id, userId: ObjectId,
  title: String, nextStep: String,
  status: 'on-track' | 'needs-attention' | 'done',
  progress: Number,             // 0-100
  dueDate: Date | null,
  createdAt: Date, updatedAt: Date,
}

// feedPosts
{ _id, userId: ObjectId, tag: String, title: String, body: String, readMinutes: Number, publishedAt: Date }
// index: { userId: 1, publishedAt: -1 }

// spaces
{ _id, userId: ObjectId, name: String, description: String, accent: String, url: String | null, createdAt: Date }

// calls
{
  _id, userId: ObjectId, voiceId: String,
  status: 'active' | 'ended',
  startedAt: Date, endedAt: Date | null,
  transcript: [{ role: 'user' | 'assistant', text: String, at: Date }],
}

// voices: global, not per user (or a config file). Only real, configured engines.
{
  _id: 'kokoro:hf_alpha',       // provider-prefixed id
  name: String, provider: 'kokoro' | 'piper' | String, source: 'open-source',
  gender: 'male' | 'female' | null, language: String, locale: String, accent: String | null,
  tags: [String], hinglishCapable: Boolean,
  providerVoiceId: String,      // the engine's own voice/model name
  previewKey: String | null,    // storage key for the sample; `previewUrl` is built from this
}

// armoryCredentials: one per user + platform. Never returned except `maskedKey`.
{
  _id, userId: ObjectId,
  platform: 'hackerone' | 'bugcrowd' | 'intigriti' | 'yeswehack',
  ciphertext: String,           // AES-256-GCM of the JSON credentials
  iv: String, tag: String,      // GCM nonce and auth tag (base64)
  keyVersion: Number,           // which env/KMS key encrypted it, for rotation
  maskedKey: String,            // e.g. '••••7f3a'
  accountHandle: String | null,
  status: 'connected' | 'error',
  lastError: { code: String, message: String } | null,
  connectedAt: Date, lastSyncedAt: Date | null,
}
// index: { userId: 1, platform: 1 } unique

// armoryPrograms: synced, read-only copies
{
  _id, userId: ObjectId, platform: String, platformProgramId: String,
  handle: String, name: String, url: String,
  state: 'public' | 'private', submissionState: 'open' | 'paused' | 'closed',
  offersBounties: Boolean, bountyRange: { min: Number, max: Number, currency: String } | null,
  scopes: [{ id: String, assetType: String, identifier: String, inScope: Boolean,
             eligibleForBounty: Boolean, maxSeverity: String, instruction: String }],
  updatedAt: Date,
}
// index: { userId: 1, platform: 1, updatedAt: -1 }, { userId: 1, platform: 1, platformProgramId: 1 } unique

// armoryReports: synced, read-only copies
{
  _id, userId: ObjectId, platform: String, platformReportId: String,
  programId: ObjectId, programName: String, title: String,
  state: String, severity: String, bounty: { amount: Number, currency: String } | null,
  url: String | null, summary: String | null,
  submittedAt: Date, updatedAt: Date,
}
// index: { userId: 1, platform: 1, updatedAt: -1 }

// connectorTokens: OAuth tokens, encrypted like armoryCredentials
{
  _id, userId: ObjectId, connectorId: String,
  ciphertext: String, iv: String, tag: String, keyVersion: Number,
  account: String | null, scopes: [String],
  status: 'connected' | 'error', expiresAt: Date | null, connectedAt: Date,
}
// index: { userId: 1, connectorId: 1 } unique

// walletTransactions
{
  _id, userId: ObjectId,
  type: 'topup' | 'usage' | 'refund',
  description: String,
  amount: { amount: Number, currency: String } | null,   // minor units
  credits: Number,              // negative for usage
  status: 'pending' | 'succeeded' | 'failed',
  topupId: ObjectId | null,
  createdAt: Date,
}
// index: { userId: 1, createdAt: -1 }
// The wallet balance/credits can be a cached field on users, updated only from webhooks and usage.

// topups
{
  _id, userId: ObjectId,
  packId: String | null, amount: { amount: Number, currency: String }, credits: Number,
  provider: 'manual_upi', orderRef: String, utr: String,
  status: 'pending' | 'succeeded' | 'failed',
  webhookEventId: String | null,   // for idempotency
  createdAt: Date, updatedAt: Date,
}
// index: { provider: 1, providerOrderId: 1 } unique

// permissions: toggles can live on a per-user document; grants are separate
{ _id, userId: ObjectId, autoRunHunts: Boolean, useConnectors: Boolean, sendEmails: Boolean,
  requireApproval: Boolean, activeScanning: Boolean }

// permissionGrants
{ _id, userId: ObjectId, label: String, connectorId: String | null, grantedAt: Date }

// feedback
{ _id, userId: ObjectId, message: String, rating: Number | null, createdAt: Date }

// issues
{
  _id, userId: ObjectId, title: String, description: String,
  diagnostics: { userAgent: String, url: String, appVersion: String } | null,
  createdAt: Date,
}

// exports
{
  _id, userId: ObjectId,
  status: 'pending' | 'ready' | 'failed',
  storageKey: String | null,    // `downloadUrl` is a short-lived signed URL built from this
  createdAt: Date, expiresAt: Date,
}
// index: { expiresAt: 1 } TTL
```

---

## Endpoint checklist

| Method | Path | Used by |
| --- | --- | --- |
| POST | `/auth/signup` | Login/Sign up |
| POST | `/auth/login` | Login/Sign up |
| POST | `/auth/guest` | Login/Sign up → Continue as guest |
| POST | `/auth/google` | Login/Sign up → Google button |
| POST | `/auth/guest/upgrade` | Settings → General (save guest account) |
| POST | `/auth/guest/upgrade/google` | Settings → General (save with Google), Google gate card (guests) |
| POST | `/auth/link/google` | Google gate card (email/password accounts) |
| POST | `/auth/logout` | Account menu → Log out |
| GET | `/me` | App start, sidebar, greeting |
| PATCH | `/me` | Settings → General (account) |
| POST | `/me/avatar` | Settings → General (account) |
| POST | `/me/password` | Settings → General (password & security) |
| GET | `/me/sessions` | Settings → General (password & security) |
| DELETE | `/me/sessions/:id` | Settings → General (password & security) |
| POST | `/me/sessions/revoke-others` | Settings → General (password & security) |
| GET | `/me/usage` | Settings → General (usage) |
| GET | `/settings` | App start |
| PATCH | `/settings` | Settings → General (language, appearance), Voice & Avatar, Data controls; sidebar resize/collapse |
| GET | `/suggestions` | New Hunt screen |
| GET | `/chats` | Sidebar (Recent Hunts), command palette |
| POST | `/chats` | First message of a new hunt |
| GET | `/chats/:id` | Chat screen |
| PATCH | `/chats/:id` | Rename |
| DELETE | `/chats/:id` | Delete |
| GET | `/chats/:id/messages` | Chat screen, "Load more" |
| POST | `/chats/:id/messages` | Send / edit (SSE, incl. `status`) |
| POST | `/chats/:id/messages/:mid/regenerate` | Regenerate (SSE, incl. `status`) |
| PUT | `/chats/:id/messages/:mid/feedback` | Thumbs up/down |
| GET | `/voices` | Settings → Voice & Avatar, call screen |
| POST | `/tts` | Settings → Voice & Avatar, read aloud |
| PUT | `/voice/device-voices` | App shell: `{ deviceId, label, voices: [{ name, lang, voiceURI, localService, default }] }` (max 60) so the agent can suggest and set (`set_voice`) voices this device has |
| GET | `/workspace/files`, `/workspace/download`, `/workspace/preview` | Library → All files |
| POST | `/calls` | Start call |
| WS | `{socketUrl}?callId=` | Call audio and events (token sent in the first `auth` frame, never in the URL) |
| POST | `/calls/:id/end` | Hang up |
| GET / POST | `/goals` | Goals page, New goal |
| PATCH / DELETE | `/goals/:id` | (ready for goal editing) |
| GET | `/feed` | Feed page |
| GET / POST | `/files` | Library, chat attachments |
| DELETE | `/files/:id` | Library delete |
| GET / POST | `/spaces` | Spaces page, New space |
| GET | `/armory/platforms` | Armory page, Settings → Armory |
| POST | `/armory/platforms/:platform/connect` | Armory page, Settings → Armory (connect dialog) |
| POST | `/armory/platforms/:platform/test` | Armory page, Settings → Armory |
| DELETE | `/armory/platforms/:platform` | Armory page, Settings → Armory |
| GET | `/armory/programs` | Armory page |
| GET | `/armory/programs/:id` | Armory page (program scope) |
| GET | `/armory/reports` | Armory page |
| GET | `/armory/reports/:id` | Armory page (report detail) |
| GET | `/connectors` | Settings → Connectors |
| POST | `/connectors/:id/connect` | Settings → Connectors |
| GET | `/connectors/:id/callback` | OAuth redirect (server only) |
| DELETE | `/connectors/:id` | Settings → Connectors |
| GET | `/wallet` | Settings → Wallet |
| POST | `/wallet/topups` | Settings → Wallet |
| GET | `/wallet/transactions` | Settings → Wallet |
| POST | `/payments/webhook/:provider` | Payment gateway (server only) |
| GET | `/permissions` | Settings → Permissions |
| PATCH | `/permissions` | Settings → Permissions |
| DELETE | `/permissions/grants/:id` | Settings → Permissions |
| POST | `/data/export` | Settings → Data controls |
| GET | `/data/export/:exportId` | Settings → Data controls |
| POST | `/data/import` | Settings → Data controls |
| POST | `/data/reset` | Settings → Data controls |
| POST | `/support/feedback` | Settings → Help & Support |
| POST | `/support/issues` | Settings → Help & Support, Account menu (Report an issue) |


---

## Hunts run on the server

A hunt is a server-side job. The browser only watches it.

- **Detach:** leaving a hunt, or closing the tab, closes the stream. Keep working.
- **Cancel:** only `POST /chats/:id/cancel` stops the work.
- **Resume:** opening a hunt whose chat has `running: true` calls
  `GET /chats/:id/events?after=<lastSeq>`.

### `GET /chats/:chatId/events?after=<seq>` (streaming)

`Accept: text/event-stream`. Replays every stored event of the current job with
`seq > after`, in order, then stays open and streams new ones live. It uses the same
event types as `POST /chats/:id/messages` (`status`, `tool`, `approval`, `delta`,
`done`, `error`), but never `user_message`. If nothing is running, send `done` with
the latest assistant message (or `{}`), then close. Keep event logs for at least
24 hours after a job ends.

### `POST /chats/:chatId/cancel`

Body `{}`. Cancels the running job, saves the partial reply, and emits `error` with
code `cancelled` (or `done`) on any open stream. `204`. Idempotent: `204` also when
nothing is running.

---

## Notifications

Shown in the bell (sidebar and mobile top bar). The client polls every 60 s while the
tab is visible, and again when the bell opens.

### Notification object

```json
{
  "id": "ntf_1",
  "type": "hunt_finished",
  "title": "Recon on example.com finished",
  "chatId": "chat_123",
  "read": false,
  "createdAt": "2026-12-01T18:00:00.000Z"
}
```

`type` is `hunt_finished`, `hunt_failed`, `approval_needed` or `info`.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/notifications?cursor=&limit=` | `{ items, nextCursor, unreadCount }`, newest first |
| POST | `/notifications/read` | `{ "ids": ["ntf_1"] }` or `{ "all": true }` → `204` |

---

## Approvals

Before a consequential action (for example sending a report, or anything the user's
[permissions](#permissions) require approval for), the agent pauses and asks.

### Approval object

```json
{
  "id": "apr_1",
  "chatId": "chat_123",
  "title": "Submit the report to HackerOne?",
  "description": "IDOR on /api/invoices, severity high, program acme.",
  "action": "armory.submit_report",
  "status": "pending",
  "createdAt": "…"
}
```

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/approvals?status=pending&chatId=` | `{ items, nextCursor }`. The hunt screen loads pending approvals for its chat. |
| POST | `/approvals/:id/approve` | Body `{}` → updated Approval. The job continues. |
| POST | `/approvals/:id/deny` | Body `{ "reason"?: string }` → updated Approval. The agent is told and adapts. |

The SSE stream also sends `event: approval` with `{ "approval": Approval }` when one is
created. `409 not_pending` if it was already decided.

---

## Jobs

Sub-agent and tool work inside a hunt, shown as small progress chips above the composer.

### Job object

```json
{ "id": "job_7", "chatId": "chat_123", "label": "subfinder · example.com", "status": "running", "progress": 0.4 }
```

`status` is `queued`, `running`, `done` or `failed`; `progress` (0–1) is optional.
Chips disappear when `done`.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/jobs?chatId=&status=` | `{ items }` |

The stream sends `event: tool` with `{ "job": Job }` on every change (upsert by `id`).

---

## Schedules

Recurring hunts, listed under Goals → Scheduled. They are created by asking the agent
in a hunt; the UI only pauses, resumes and deletes them.

### Schedule object

```json
{
  "id": "sch_1",
  "title": "Weekly recon on example.com",
  "prompt": "Run passive recon on example.com and report changes",
  "cron": "0 9 * * 1",
  "cadenceLabel": "Mondays at 09:00",
  "timezone": "Asia/Kolkata",
  "status": "active",
  "nextRunAt": "…",
  "lastRunAt": null
}
```

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/schedules` | `{ items }` |
| POST | `/schedules` | `{ title, prompt, cron, timezone }` → `201` Schedule |
| PATCH | `/schedules/:id` | Any of `title`, `prompt`, `cron`, `timezone`, `status` (`active`/`paused`) → Schedule |
| DELETE | `/schedules/:id` | `204` |

**They actually run.** A scheduler loop (inline worker and the separate worker, every
`SCHEDULER_POLL_MS`, default 30 s) finds due schedules across users, claims each with a
Mongo lease (no double-fire across restarts or instances), starts a hunt turn with the
schedule's `prompt` in its chat, advances `nextRunAt` from the cron in the schedule's
timezone, sets `lastRunAt` and sends an in-app notification. A hunt that is busy is retried a
minute later. On a free host that sleeps, schedules fire only while the service is awake.

**Agent tools.** `create_schedule`, `list_schedules`, `cancel_schedule`, and
`set_reminder { at (ISO) | inMinutes, note, chatId? }`: a one-time timer for the agent itself.
When it fires the agent wakes up in that hunt with "Reminder you set: <note>", checks its
`task_list` and its sub-agents' results (`list_past_jobs`) and continues. Reminders are
Schedule rows with `kind: "reminder"`.

**Caps (per user, env):** `SCHEDULE_MAX_ACTIVE_PER_USER` (20) active schedules,
`SCHEDULE_MIN_INTERVAL_MINUTES` (5) minimum interval between runs,
`REMINDER_MAX_PENDING_PER_USER` (50) pending reminders. Over the cap: `422`/tool error.

**Sub-agents.** A finished sub-agent's result is fed back to its parent job; if the parent
already finished its turn, the agent is woken in the hunt with the result. Nesting is allowed up
to `AGENT_MAX_SUBAGENT_DEPTH` (2).

---

## Live sync (`GET /events/stream?after=<seq>`)

One per-user SSE stream so a second device (phone + laptop on the same account) sees changes
without a reload. Authenticated like the other streams. Events (each with a per-user `seq`):
`chat_created`, `chat_updated` (rename/preview), `chat_deleted`, `message_added`,
`messages_truncated`, `chat_status` (`{ chatId, running }`), `message_reaction`
(`{ chatId, messageId, reactions: { user, agent } }`, the full reactions of that message after
a user or B0SS reaction) and `settings_changed` (`{ settings }`, so theme/language/voice follow
the account). `after` resumes after the last
`seq` the client saw; `: ping` heartbeats every 20 s. The client subscribes once, updates the
sidebar, appends to an open chat, follows `/chats/:id/events` when that chat has a running
job (to stream the other device's live reply), and refetches on window focus and reconnect.

Caveat: a guest account is tied to one browser, so cross-device sync needs an account the
user can sign in to elsewhere — in practice a Google-linked one.

---

## Memories

What the agent remembers about the user, managed in Settings → Data controls → Memory.

### Memory object

```json
{ "id": "mem_1", "content": "Prefers reports in English with CVSS 3.1 scores", "source": "chat_123", "createdAt": "…", "updatedAt": "…" }
```

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/memories?q=&cursor=&limit=` | `{ items, nextCursor }` |
| PATCH | `/memories/:id` | `{ content }` → Memory |
| DELETE | `/memories/:id` | `204` |

### Endpoint summary (agent)

| Method | Path | Used by |
| --- | --- | --- |
| GET | `/chats/:id/events?after=` | Hunt screen (resume) |
| POST | `/chats/:id/cancel` | Hunt screen (Stop) |
| GET | `/files/:id/download` | Library (download) |
| GET | `/notifications` | Bell |
| POST | `/notifications/read` | Bell |
| GET | `/approvals` | Hunt screen |
| POST | `/approvals/:id/approve` | Hunt screen (approval card) |
| POST | `/approvals/:id/deny` | Hunt screen (approval card) |
| GET | `/jobs` | Hunt screen (reserved; chips come from `tool` events) |
| GET / POST | `/schedules` | Goals → Scheduled |
| PATCH / DELETE | `/schedules/:id` | Goals → Scheduled |
| GET | `/memories` | Settings → Data controls |
| PATCH / DELETE | `/memories/:id` | Settings → Data controls |
