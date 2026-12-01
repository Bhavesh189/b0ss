# B0SS frontend audit

**Scope:** every file under `src/`, plus `index.html`, `README.md`, `.env.example` and the deploy workflow,
as they stood after commit `8b51a5b` (Add GitHub Pages deploy workflow and base path support).

**Goal:** turn a good-looking demo into a frontend that can sit on a real Node.js + database
backend, with nothing hardcoded and a polished UI.

Each finding lists what was wrong and what changed. File paths refer to the code *before* the refactor
unless they say "now".

---

## 1. Hardcoded data and strings

| # | Finding | Change |
| --- | --- | --- |
| 1.1 | `services/mockData.js` was one file of sample chats, goals, feed, ideas, files, spaces and voices, imported directly by `services/api.js`. All mock data was baked into the only data module. | Split into `services/mock/fixtures/*` (one file per domain). Only the mock adapter imports them, and it's loaded with a dynamic `import()` only in demo mode. |
| 1.2 | Fixtures used fixed dates (Nov/Dec 2026) and pre-formatted display fields: `dueLabel: 'Due Dec 15'`, `updatedLabel: '2 hours ago'`, `size: '2.4 MB'`, `type: 'pdf'`. A backend would have had to send display strings. | Fixtures now generate relative ISO dates (`minutesAgo`, `daysFromNow`), sizes in bytes, and a `kind` + `mimeType`. All formatting moved to `utils/date.js` and `utils/format.js`. |
| 1.3 | Fixtures contained personal content (a Goa trip, the Diwali reel, "Maa ki recipes"). | Replaced with neutral sample content. The demo user is `Bhavesh` / `demo@b0ss.app` and lives only in `fixtures/user.js`. |
| 1.4 | `ChatPage.jsx` had a `chatTitles` map that hardcoded titles for known chat IDs. | Titles come from `GET /chats/:id`. The server sets them from the first message and returns them in the stream's `done` event. |
| 1.5 | `useCallSession.js` had hardcoded demo captions (including "Hi Bhavesh!") and timer-driven fake turns inside the component hook. | The hook is driven only by `api.call.connect()` events. The fake turn-taking moved to `services/mock/call.js` with its script in `fixtures/callScript.js`. |
| 1.6 | `SettingsContext` had defaults `userName: 'Bhavesh'`, `voiceId: 'warm-indian'` and `language: 'Hinglish'` (a display string), and wrote straight to `localStorage`. | User name moved to the profile (`GET/PATCH /me`). Defaults live in `config/app.js` (`DEFAULT_SETTINGS`), language is a code (`hinglish`), and voice is `null` until chosen. Settings load and save through `api.settings` (debounced). `localStorage` is only used inside the mock adapter and for the auth token. |
| 1.7 | `Sidebar` filtered `chat.id !== 'main'`, a magic ID. | Removed. The sidebar shows the real chat list from `ChatsContext`. |
| 1.8 | `getVoices()` and `getSuggestions()` were synchronous mock calls used straight from components. | Both are async service calls (`GET /voices`, `GET /suggestions`) with loading/error handling. |
| 1.9 | All UI text was inline in JSX, mixing English and Hinglish. Status label maps (`statusText`, `typeLabels`, `statusLabels`) were defined in each page. | Every string moved to `i18n/en.js`, read with `t('key', vars)`. Adding Hindi/Hinglish means adding a dictionary. Status labels are keyed by the API value (`goals.status.on-track`). |
| 1.10 | The nav items were duplicated in `Sidebar.jsx` and `BottomNav.jsx`, and route strings (`'/'`, `'/goals'`, `'/chat/new'`…) were scattered everywhere. | `config/app.js` has `ROUTES`, `NAV_ITEMS` and `MOBILE_TABS`. Components use `ROUTES.chat(id)` etc. |
| 1.11 | App name, theme colour (`#0f1115` in `index.html`, a different `--bg`), and library badge colours were hex literals in component CSS. | `APP` and `THEME_COLORS` in config. Badge colours are `--file-*` tokens with separate dark-theme values. The `theme-color` meta follows the active theme. |
| 1.12 | `NotFoundPage` used inline styles. | Moved to `NotFoundPage.css` and tokens. |

## 2. Magic numbers

| # | Finding | Change |
| --- | --- | --- |
| 2.1 | Composer max height `200`, demo delays, stream chunk speed, call turn timings (`3200`, `4000`) and toast duration were literals inside components. | UI limits live in `LIMITS` (`composerMaxHeight`, `messageMaxLength`, `attachmentsPerMessage`, `attachmentMaxBytes`, `sidebarChats`, `pageSize`, `messageGroupGapMs`, `autoScrollThreshold`, `toastDurationMs`). Mock-only timings are named constants inside `services/mock/*`. |
| 2.2 | Font sizes in rem/px were sprinkled across CSS (`0.85rem`, `0.92rem`, `1.15rem`…), and z-indices `10/20/30/50` were hardcoded. | A type scale (`--text-xs` … `--text-3xl`), spacing, radius, duration/easing and `--z-*` tokens in `variables.css`. Components use them. |

## 3. Architecture and duplicated logic

| # | Finding | Change |
| --- | --- | --- |
| 3.1 | `services/api.js` mixed a never-used `request()` helper with inline mocks. There was no auth header, no timeout, no abort, and errors weren't normalised. | `services/http/client.js` is one client covering base URL, Bearer token, timeout combined with the caller's `AbortSignal`, `ApiError` with stable codes, a 401 hook, SSE streaming (`stream`) and XHR upload with progress. |
| 3.2 | There was no streaming or realtime abstraction: chat "streaming" was a `setTimeout` loop in `useChat`, and voice had nothing. | `http/sse.js` parses `text/event-stream`. `http/socket.js` wraps WebSocket (JSON + binary, queue before open). The REST call adapter does `POST /calls` → WS → MediaRecorder chunks → audio playback. |
| 3.3 | No domain separation. | `services/rest/{auth,chats,call,goals,feed,ideas,library,spaces,settings}.js`, mirrored by `services/mock/*`, chosen by env in `services/index.js`. |
| 3.4 | Env was read ad hoc. | `config/env.js` is the only reader of `import.meta.env`, and documents `VITE_API_BASE_URL`, `VITE_USE_MOCKS`, `VITE_VOICE_WS_URL`, `VITE_AUTH_ENABLED`, `VITE_REQUEST_TIMEOUT_MS` (see `.env.example`). |
| 3.5 | `Sidebar` and the chat screen each loaded chats separately, so a new chat never appeared in the sidebar. | `ChatsContext` is the shared, paged chat list with `upsert/create/rename/remove`, used by the sidebar, chat screen, command palette and Ideas. |
| 3.6 | There was no auth concept. | `AuthContext` (current user from `GET /me`, login/logout, 401 → signed out), `RequireAuth` route guard, placeholder `LoginPage`. All of it is off in demo mode. |
| 3.7 | The tiny markdown renderer in `utils/markdown.jsx` only handled paragraph-level lists/headings and had no link safety. | `components/markdown/Markdown.jsx` is a line-based parser (headings/lists don't need blank lines), handles open code fences while streaming, allows only `http(s)`/`mailto` links, and builds React elements only, never innerHTML. `CodeBlock` has a copy button. |

## 4. Missing states

| # | Finding | Change |
| --- | --- | --- |
| 4.1 | `useAsync` had no reload, and no page handled `error`: a failed request meant an endless skeleton. | `useAsync` returns `reload`/`setData` and ignores stale responses. `usePagedList` adds cursor paging. `AsyncContent` renders skeleton → error with **Try again** → empty state → content on every data screen. |
| 4.2 | There were no empty states except a library search message. | `EmptyState` with an icon, copy and a call to action (e.g. "New goal") on Goals, Feed, Ideas, Library, Spaces, Sidebar chats and library search. |
| 4.3 | `useChat` ignored load errors and unknown chat IDs, and a failed send left a stuck typing bubble. | The new `features/chat/useChat.js` has `loading / ready / error / not_found` states. A failed reply keeps its partial text and shows an inline error with retry. Stop keeps what streamed. |
| 4.4 | `/chat/new` was a fake route that wasn't a real chat. | `/` is the new-chat screen. The chat is created on first send, then the URL becomes `/chat/:id` and the queued first message streams. |
| 4.5 | There was no feedback after actions. | A toast system (`ToastContext` + `Toaster`, `aria-live`) for created, deleted and failed. |

## 5. Dead or fake controls

| # | Finding | Change |
| --- | --- | --- |
| 5.1 | **New goal**, **New space** did nothing. | Modal forms → `POST /goals`, `POST /spaces`, optimistic insert + toast. |
| 5.2 | **Build it** / **Not now** on Ideas did nothing. | Build → `POST /ideas/:id/build` → opens the new chat and sends the returned prompt. Not now → `POST /ideas/:id/dismiss` + toast. |
| 5.3 | **Ask about this** on Feed did nothing. | Opens a new chat with the question prefilled. |
| 5.4 | **Read aloud**, thumbs, mic (dictation), speaker were visual only. | Read aloud uses `speechSynthesis` (hidden if unsupported). Thumbs up/down → `PUT …/feedback` with `aria-pressed`. Dictation uses Web Speech recognition (disabled with an explanation if unsupported). The call speaker/mute reach the call session. |
| 5.5 | Attachments were only file names in state and never uploaded. | Upload on pick/paste/drop through `api.library.upload` with progress chips, size/count limits and cancel. Messages send `attachmentIds`. |
| 5.6 | Library rows looked clickable but did nothing. There was no upload or delete. | Rows link to `file.url` when present. Upload button with progress, delete with confirmation, debounced server-side search (`?q=`), paging. |

## 6. Accessibility

| # | Finding | Change |
| --- | --- | --- |
| 6.1 | Message actions were hover-only, so they couldn't be reached by keyboard and were invisible on touch. | Shown on hover, on `:focus-within`, always for the latest reply, and always on touch devices (`hover: none`). |
| 6.2 | Skeleton had `aria-busy` with no role or label. | `role="status"` + `aria-label` ("Loading…"). |
| 6.3 | The goal progress bar was a plain div. | `role="progressbar"` with value/min/max and a label. Upload bars too. |
| 6.4 | Library rows were clickable `li`s, and space cards weren't focusable. | Real links/buttons. Spaces with a URL are links; spaces still being built are plain cards. |
| 6.5 | Icon buttons had inconsistent or missing labels, and some labels were hardcoded English. | `IconButton` requires `label` (used for `aria-label` and the tooltip), and every label comes from i18n. |
| 6.6 | The chat had no live region. | The message list is `role="log"` with `aria-live="polite"`. The typing indicator is `role="status"`. |
| 6.7 | There was no skip link. The mobile drawer didn't move focus. | Skip link to `#main-content`. The drawer focuses its first item, closes on Escape, and is `visibility: hidden` when closed so it can't be tabbed into. |
| 6.8 | There were no modal/menu semantics. | `Modal` and `CommandPalette` use native `<dialog>` (focus trap, Esc, top layer). The menu uses `role="menu"` with arrow keys. The palette follows the ARIA combobox/listbox pattern with `aria-activedescendant`. |
| 6.9 | The theme ignored the OS preference, and the dark-mode file badges and some faint text had low contrast. | The theme follows `prefers-color-scheme` until the user picks one (set before first paint in `index.html`). Dark `--file-*` tokens are brighter, and `--text-faint` was raised in both themes. |
| 6.10 | Animations ignored `prefers-reduced-motion`. | A global reduced-motion override turns off animations and transitions. |

## 7. UX and visual polish

| # | Finding | Change |
| --- | --- | --- |
| 7.1 | Messages had no grouping, timestamps or date context. | Messages from the same sender within 5 minutes are grouped (tighter corners, one avatar), with day dividers ("Today", "Yesterday", dates) and per-message times. |
| 7.2 | Autoscroll always jumped to the bottom, even when the user had scrolled up to read. | `useStickToBottom` only follows the stream when you're near the bottom. Otherwise a floating scroll-to-latest button appears. |
| 7.3 | You couldn't edit or regenerate. | Edit the last user message inline (Enter to resend, Esc to cancel; the server drops later messages), regenerate the last reply, retry a failed reply. |
| 7.4 | There were no keyboard shortcuts. | `Ctrl/⌘+K` command palette (actions, pages, chats; type to filter), `Ctrl/⌘+Shift+O` new chat, `/` focuses the composer. Hints are shown in the sidebar and composer. |
| 7.5 | Components were inconsistent: buttons, inputs and cards were styled per page, and Settings had its own `TextField`. | Shared `Button` (primary/secondary/ghost/danger, sizes, loading), `IconButton`, `Field/TextField/SelectField`, `Modal`, `Menu`, `Toaster`, `Avatar`, `Kbd`, `StateMessage`, `.card`/`.grid`/`.stack`/`.tag` utilities. |
| 7.6 | Motion was flat. | Subtle page-in, staggered card entrances, message slide-in, a blinking caret while streaming, gradient progress bars that grow in, a floating welcome orb, a gradient ring while dictating, a pulsing stop button, and springy send/tab icons. All of it is disabled under reduced motion. |
| 7.7 | Mobile: double bottom padding, and the chat header duplicated the top bar's call button. | Safe-area insets (`viewport-fit=cover`), a translucent blurred bottom nav, a drawer with a backdrop fade, a search button in the top bar, the duplicate call button hidden, 44 px touch targets. |
| 7.8 | There was no demo indication. | A "Demo mode" badge in the sidebar (with a tooltip explaining `VITE_API_BASE_URL`) whenever mocks are active. |

## 8. Build and deploy

| # | Finding | Change |
| --- | --- | --- |
| 8.1 | Base path support (`VITE_BASE` → Vite `base` → `BrowserRouter basename`) worked but wasn't documented. | Kept as is, documented in the README and `.env.example`. The deploy workflow builds with `VITE_BASE: /` for the hackwithai.xyz root domain. `VITE_BASE=/b0ss-frontend/` still builds correctly. |
| 8.2 | `.env.example` only had `VITE_API_BASE_URL`. | All variables are documented with safe defaults (empty `VITE_USE_MOCKS` = automatic). |
| 8.3 | The README described `api.js`/`mockData.js` and a manual "replace each function" migration. | Rewritten: env vars, mock vs real mode, structure, shortcuts, deployment. The backend contract is in `docs/API_CONTRACT.md`. |

---

## Still open / next steps

- **Backend.** Build the Node.js API from `docs/API_CONTRACT.md`. Then set `VITE_API_BASE_URL` in the deploy workflow.
- **Real auth.** `LoginPage` is a placeholder email/password form. Swap it for whatever the backend chooses (OAuth, magic link).
- **Hindi / Hinglish UI.** The dictionary is ready (`i18n/en.js`), but no translation exists yet. `replyLanguage` currently affects the assistant's replies and dictation, not the UI language.
- **Goal editing.** `PATCH`/`DELETE /goals/:id` exist in the service but have no UI yet.
- **Tests.** Verification was a scripted jsdom run of every route and the main flows plus headless screenshots (not committed as a test suite). Adding Vitest + Testing Library around `useChat`, `groupMessages`, `Markdown` and the SSE parser would be the next step.
