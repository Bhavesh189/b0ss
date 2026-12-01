# B0SS API contract

Everything the frontend expects from the backend. The REST adapter in
`src/services/rest/` is written against this document, and the mock adapter in
`src/services/mock/` returns the same shapes, so you can build the Node.js API
straight from it and flip the frontend over by setting `VITE_API_BASE_URL`.

- [Conventions](#conventions)
- [Auth and profile](#auth-and-profile)
- [Chats and messages](#chats-and-messages) (with the streaming protocol)
- [Voice calls](#voice-calls) (WebSocket protocol)
- [Goals](#goals) · [Feed](#feed) · [Ideas](#ideas) · [Files](#files-library) · [Spaces](#spaces) · [Settings](#settings) · [Suggestions and voices](#suggestions-and-voices)
- [Suggested MongoDB models](#suggested-mongodb-models)
- [Endpoint checklist](#endpoint-checklist)

---

## Conventions

**Base URL.** All paths below are relative to `VITE_API_BASE_URL`
(for example `https://api.hackwithai.xyz/v1`). The frontend never adds a prefix of its own.

**Format.** JSON in, JSON out (`Content-Type: application/json`), except:

- chat replies, which stream as `text/event-stream`
- file upload, which is `multipart/form-data`
- `204 No Content` is fine for deletes and other empty answers

**Auth.** Every request carries `Authorization: Bearer <token>` once the user has
signed in. The token comes from `POST /auth/login` and is kept in `localStorage`
under `b0ss.authToken`. On any `401` the frontend drops the session and shows `/login`.
The voice WebSocket can't send headers, so it passes the token as `?token=` instead.

**IDs and dates.** IDs are opaque strings (a Mongo `ObjectId` as a hex string is fine).
Dates are ISO 8601 strings in UTC, for example `"2026-12-01T16:30:00.000Z"`. The
frontend does all date formatting itself ("Today", "2 Dec"), so never send display strings.

**Sizes and numbers** are plain numbers: file `size` in bytes, `progress` 0 to 100,
`readMinutes` as an integer.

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

`code` is what the frontend branches on. Use these:

| HTTP | `code` | When |
| --- | --- | --- |
| 400 / 422 | `validation` | Bad or missing input. Put field info in `details`. |
| 401 | `unauthorized` | No token, bad token, expired session |
| 403 | `forbidden` | Signed in, but not allowed (e.g. someone else's chat) |
| 404 | `not_found` | The resource doesn't exist |
| 409 | `conflict` | Duplicate or state clash |
| 413 | `file_too_large` | Upload over the limit |
| 429 | `rate_limited` | Too many requests. Add a `Retry-After` header. |
| 5xx | `server` | Anything unexpected |

If the body is missing, the frontend derives `code` from the status. Client-side it
also produces `network`, `timeout` and `aborted`, which you never need to send.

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

---

## Auth and profile

The UI only needs a token and a user. Password, OAuth or magic-link: that's up to the backend.
Auth is switched off in mock mode and can be switched off against a real backend
with `VITE_AUTH_ENABLED=false` while auth isn't built yet. In that case the
frontend skips `/login`, still calls `GET /me`, and expects the server to resolve a default user.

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

Wrong credentials should return `401 unauthorized`.

### `POST /auth/logout`

Invalidates the token server side. `204`. The frontend clears its token either way.

### `GET /me`

Returns the signed-in **User**:

```json
{ "id": "usr_1", "name": "Bhavesh", "email": "you@example.com", "avatarUrl": "https://…/avatar.png" }
```

### `PATCH /me`

Partial update of the profile; today the UI only sends `name`. Returns the updated User.

```json
{ "name": "Bhavesh Sharma" }
```

---

## Chats and messages

### Chat object

```json
{
  "id": "chat_123",
  "title": "Plan for tomorrow",
  "preview": "Kal ka plan ready hai",
  "createdAt": "2026-12-01T10:00:00.000Z",
  "updatedAt": "2026-12-01T10:02:00.000Z"
}
```

`title` may be `""` for a brand-new chat. The server should set it from the first
user message, or with a short LLM-generated title, and return it in the `done` event.
`preview` is a short plain-text snippet of the last reply.

### Message object

```json
{
  "id": "msg_456",
  "role": "user",
  "content": "Kal ke liye ek plan bana de",
  "attachments": [
    { "id": "file_9", "name": "notes.pdf", "size": 52011, "mimeType": "application/pdf", "url": "https://…" }
  ],
  "feedback": null,
  "createdAt": "2026-12-01T10:00:00.000Z"
}
```

- `role` is `"user"` or `"assistant"`.
- `content` is Markdown. The UI renders headings, **bold**, *italic*, `inline code`,
  fenced code blocks, lists and `http(s)`/`mailto` links. Raw HTML is shown as text, never executed.
- `feedback` is `"up"`, `"down"` or `null`, and only applies to assistant messages.
- `attachments` is optional, and is usually only present on user messages.

### `GET /chats?cursor=&limit=`

Paged list of Chat objects, **most recently updated first**.

### `POST /chats`

```json
// request (title is optional)
{ "title": "Weekly money check-in" }
// 201: Chat
```

The "new chat" screen creates the chat right before the first message is sent.

### `GET /chats/:chatId`

Returns the Chat, or `404 not_found` (the UI shows a "chat doesn't exist" state).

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
  "content": "Plan my week",
  "attachmentIds": ["file_9"],
  "editOf": "msg_456"
}
```

- `attachmentIds` are IDs returned by `POST /files`. Resolve them into `attachments` on the saved message.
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
data: {"message":{"id":"msg_789","role":"user","content":"Plan my week","attachments":[],"createdAt":"…"}}

event: delta
data: {"text":"Ye raha "}

event: delta
data: {"text":"tumhara plan"}

event: done
data: {"message":{"id":"msg_790","role":"assistant","content":"Ye raha tumhara plan…","feedback":null,"createdAt":"…"},"chat":{"id":"chat_123","title":"Plan my week","preview":"Ye raha tumhara plan","createdAt":"…","updatedAt":"…"}}
```

| Event | Data | Meaning |
| --- | --- | --- |
| `user_message` | `{ message }` | The saved user message. It replaces the optimistic one, so send it first. |
| `delta` | `{ text }` | The next chunk of the reply. The UI appends chunks in order. |
| `done` | `{ message, chat }` | The final saved assistant message plus the updated chat (new title/preview/`updatedAt`). End the stream after this. |
| `error` | `{ error: { code, message } }` | Something failed mid-stream. The UI keeps the partial text and offers "Try again". |

**Stop button.** The client aborts the fetch, so the connection closes. Detect the
disconnect (`req.on('close')`), stop generating, and save what you have so far.

Keep-alive comments (`: ping`) are ignored by the client and are welcome on slow models.

### `POST /chats/:chatId/messages/:messageId/regenerate` (streaming)

`messageId` is an assistant message. Delete it (and anything after it) and stream a
new reply to the user message before it. Body `{}`. Same events as above, without `user_message`.

### `PUT /chats/:chatId/messages/:messageId/feedback`

```json
{ "value": "up" }   // "up" | "down" | null (cleared)
```

Answer `200 { "ok": true }` or `204`.

---

## Voice calls

The call screen streams microphone audio to the server and plays back the assistant's audio.

### `POST /calls`

```json
// request
{ "voiceId": "voice_warm" }   // null = the user's default voice

// 201
{ "callId": "call_42", "socketUrl": "wss://api.hackwithai.xyz/v1/voice" }
```

`socketUrl` is optional. Without it the client uses `VITE_VOICE_WS_URL`, or
`VITE_API_BASE_URL` with `http` swapped for `ws` plus `/voice`.

### WebSocket `GET {socketUrl}?callId=call_42&token=<token>`

Authenticate with the `token` query parameter and check that the call belongs to the user.

**Client → server**

| Frame | Meaning |
| --- | --- |
| binary | Microphone audio: `audio/webm;codecs=opus` chunks from `MediaRecorder`, one every 250 ms |
| `{"type":"mute","muted":true}` | The user muted or unmuted. Audio pauses while muted. |
| `{"type":"end"}` | The user hung up. Close the socket. |

**Server → client** (JSON text frames)

| Frame | Meaning |
| --- | --- |
| `{"type":"state","state":"listening"}` | One of `connecting`, `listening`, `thinking`, `speaking`. Drives the orb and status text. |
| `{"type":"caption","role":"assistant","text":"Hi! Bolo…","final":true}` | Live caption. `role` can also be `"user"` for transcripts, which the UI currently ignores. |
| `{"type":"audio","data":"<base64>","mimeType":"audio/mpeg"}` | A playable chunk of assistant speech. Chunks are queued and played in order. |
| `{"type":"error","error":{"code":"…","message":"…"}}` | The UI shows "the call could not connect". |

When the socket closes, the UI shows "Call ended".

### `POST /calls/:callId/end`

Called on hang-up, after the socket is closed, for bookkeeping (duration, transcript). `204`.

---

## Goals

### Goal object

```json
{
  "id": "goal_1",
  "title": "Launch portfolio v2",
  "status": "on-track",
  "progress": 62,
  "nextStep": "Finish project case studies",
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
  "tag": "For your work",
  "title": "React 19 actions can replace half your form boilerplate",
  "body": "A quick look at useActionState…",
  "readMinutes": 3,
  "publishedAt": "2026-12-01T08:00:00.000Z"
}
```

`GET /feed?cursor=&limit=` returns a paged list, newest first.

"Ask about this" doesn't call the API; it opens a new chat with a prefilled question.

---

## Ideas

### Idea object

```json
{
  "id": "idea_1",
  "title": "Weekly money check-in",
  "description": "A Sunday summary of what you spent and what is coming up.",
  "category": "Finance",
  "createdAt": "2026-11-30T12:00:00.000Z"
}
```

| Method | Path | Response |
| --- | --- | --- |
| GET | `/ideas` | `{ items: Idea[] }` (active ideas only) |
| POST | `/ideas/:ideaId/dismiss` | `204`. Hide it for this user. |
| POST | `/ideas/:ideaId/build` | `201 { chat: Chat, prompt: string }` |

`build` marks the idea as accepted and creates a chat titled after it. The client
then opens that chat and sends `prompt` (for example `Let's build "Weekly money check-in". …`)
as the first message through the normal streaming endpoint.

---

## Files (Library)

### File object

```json
{
  "id": "file_1",
  "name": "Portfolio wireframes.pdf",
  "kind": "pdf",
  "mimeType": "application/pdf",
  "size": 2516582,
  "url": "https://cdn.example.com/files/file_1.pdf",
  "updatedAt": "2026-12-01T14:00:00.000Z"
}
```

`kind` sets the badge colour. It's one of `pdf`, `doc`, `sheet`, `slides`, `video`,
`image`, `audio` or `other`; derive it from the MIME type. `url` should be a link the
browser can open (a signed URL is fine); `null` hides the link.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/files?q=&cursor=&limit=` | Paged, newest first. `q` is a case-insensitive name search (the UI debounces it). |
| POST | `/files` | `multipart/form-data` with a single `file` field. Returns `201` File. The UI shows upload progress. |
| DELETE | `/files/:fileId` | `204` |

The chat composer uploads attachments through the same `POST /files` before
sending, then passes the IDs as `attachmentIds`.

---

## Spaces

### Space object

```json
{
  "id": "space_1",
  "name": "Habit tracker",
  "description": "Daily streaks for water, reading and workouts.",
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

Per-user preferences, separate from the profile.

```json
{
  "theme": "dark",
  "assistantName": "B0SS",
  "voiceId": "voice_warm",
  "replyLanguage": "hinglish",
  "notifications": true,
  "proactiveTips": true
}
```

| Field | Values |
| --- | --- |
| `theme` | `"light"`, `"dark"`, or `null` (follow the device) |
| `assistantName` | string, max 40 characters |
| `voiceId` | an ID from `GET /voices`, or `null` for the default |
| `replyLanguage` | `"en"`, `"hi"` or `"hinglish"` |
| `notifications`, `proactiveTips` | boolean |

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/settings` | Return defaults for a new user. Don't 404. |
| PATCH | `/settings` | Partial update; returns the full settings. The UI batches changes and sends them about 400 ms after the last edit. |

---

## Suggestions and voices

### `GET /suggestions`

Starter prompts for the empty chat screen. Four short strings work best.

```json
{ "items": ["Plan my day tomorrow", "Review my React component", "Find a gift under ₹2,000", "Summarise this PDF"] }
```

### `GET /voices`

```json
{
  "items": [
    { "id": "voice_warm", "label": "Warm", "description": "Calm Indian voice, friendly and clear", "language": "en-IN" }
  ]
}
```

The first voice is treated as the default when the user hasn't picked one.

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
  passwordHash: String,         // if you use password auth (bcrypt/argon2), never returned
  avatarUrl: String | null,
  createdAt: Date, updatedAt: Date,
}

// sessions (only if tokens are opaque; skip with JWTs + a denylist)
{ _id, userId: ObjectId, tokenHash: String, expiresAt: Date, createdAt: Date }
// index: { tokenHash: 1 } unique, { expiresAt: 1 } TTL

// settings: one document per user
{
  _id, userId: ObjectId,        // unique index
  theme: 'light' | 'dark' | null,
  assistantName: String,        // default 'B0SS'
  voiceId: String | null,
  replyLanguage: 'en' | 'hi' | 'hinglish',   // default 'hinglish'
  notifications: Boolean, proactiveTips: Boolean,
  updatedAt: Date,
}

// chats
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

// ideas
{
  _id, userId: ObjectId,
  title: String, description: String, category: String,
  status: 'active' | 'dismissed' | 'built',
  chatId: ObjectId | null,      // set when built
  createdAt: Date,
}

// spaces
{ _id, userId: ObjectId, name: String, description: String, accent: String, url: String | null, createdAt: Date }

// calls
{
  _id, userId: ObjectId, voiceId: String,
  status: 'active' | 'ended',
  startedAt: Date, endedAt: Date | null,
  transcript: [{ role: 'user' | 'assistant', text: String, at: Date }],
}

// voices: global, not per user (or a config file)
{ _id: 'voice_warm', label: String, description: String, language: String, provider: String, providerVoiceId: String }
```

---

## Endpoint checklist

| Method | Path | Used by |
| --- | --- | --- |
| POST | `/auth/login` | Login page |
| POST | `/auth/logout` | Settings → Sign out |
| GET | `/me` | App start, sidebar, greeting |
| PATCH | `/me` | Settings → Your name |
| GET | `/settings` | App start |
| PATCH | `/settings` | Settings page, theme toggle |
| GET | `/suggestions` | New chat screen |
| GET | `/chats` | Sidebar, command palette |
| POST | `/chats` | First message of a new chat |
| GET | `/chats/:id` | Chat screen |
| PATCH | `/chats/:id` | Rename |
| DELETE | `/chats/:id` | Delete |
| GET | `/chats/:id/messages` | Chat screen, "Load more" |
| POST | `/chats/:id/messages` | Send / edit (SSE) |
| POST | `/chats/:id/messages/:mid/regenerate` | Regenerate (SSE) |
| PUT | `/chats/:id/messages/:mid/feedback` | Thumbs up/down |
| GET | `/voices` | Settings, call screen |
| POST | `/calls` | Start call |
| WS | `{socketUrl}?callId&token` | Call audio and events |
| POST | `/calls/:id/end` | Hang up |
| GET / POST | `/goals` | Goals page, New goal |
| PATCH / DELETE | `/goals/:id` | (ready for goal editing) |
| GET | `/feed` | Feed page |
| GET | `/ideas` | Ideas page |
| POST | `/ideas/:id/dismiss` | "Not now" |
| POST | `/ideas/:id/build` | "Build it" |
| GET / POST | `/files` | Library, chat attachments |
| DELETE | `/files/:id` | Library delete |
| GET / POST | `/spaces` | Spaces page, New space |
