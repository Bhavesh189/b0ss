# B0SS — personal assistant frontend

The web frontend for **B0SS**, a personal AI assistant: streaming chat, voice calls,
goals, a personal feed, ideas, a file library, mini-app "spaces" and settings.

React 19 + Vite + **plain CSS** (no UI library). Every screen talks to a service layer
that has two interchangeable adapters:

- **mock**: in-memory sample data, so the whole app works with no backend (demo mode)
- **rest**: the real Node.js API, described endpoint by endpoint in [`docs/API_CONTRACT.md`](docs/API_CONTRACT.md)

Components never know which one they're using.

![Chat, dark](docs/screenshots/desktop-dark-chat.png)

## Getting started

Requires Node.js 18+.

```bash
npm install
npm run dev       # http://localhost:5173, demo mode by default
npm run build     # production build into dist/
npm run preview   # serve the production build
```

## Environment variables

Copy `.env.example` to `.env.local`. Vite reads these at build time.

| Variable | Default | What it does |
| --- | --- | --- |
| `VITE_API_BASE_URL` | empty | Backend base URL, e.g. `https://api.hackwithai.xyz/v1`. Empty means demo mode. |
| `VITE_USE_MOCKS` | auto | `true` forces demo mode, `false` forces the real API. Empty means demo mode only when there's no API URL. |
| `VITE_VOICE_WS_URL` | derived | WebSocket URL for calls. Defaults to the API URL with `ws(s)://` and `/voice`. |
| `VITE_AUTH_ENABLED` | on with a backend | Sign-in page + route guard. Set `false` while the backend has no auth. Always off in demo mode. |
| `VITE_REQUEST_TIMEOUT_MS` | `20000` | REST request timeout. Streams only time out until the first byte. |
| `VITE_BASE` | `/` | Sub-path the site is served from. `/` for hackwithai.xyz; `/b0ss-frontend/` for a GitHub Pages project URL. |

## Mock vs real mode

**Demo mode** (no `VITE_API_BASE_URL`) loads `src/services/mock/`. It streams fake
replies word by word, fakes upload progress, simulates a voice call, and keeps
settings and your profile name in `localStorage` (the only place the app writes there,
apart from the auth token). Everything else resets on reload. A "Demo mode" badge sits in the sidebar.

**Real mode** uses `src/services/rest/` and one HTTP client (`src/services/http/client.js`):

- adds the `Authorization: Bearer` header
- applies timeouts and `AbortController` cancellation
- normalises every failure into an `ApiError` with a stable `code`
- calls `/login` on a 401

Chat replies stream over SSE (`http/sse.js`), voice goes over a WebSocket (`http/socket.js`),
and uploads use XHR so progress can be shown.

The mock adapter is loaded with a dynamic `import()`, so it isn't part of the main bundle in real mode.

To build the backend, follow [`docs/API_CONTRACT.md`](docs/API_CONTRACT.md):
endpoints, request/response JSON, stream and WebSocket events, error format,
pagination and suggested MongoDB models.

## Features

| Screen | Route | Highlights |
| --- | --- | --- |
| New chat | `/` | Greeting, starter prompts from the API; the chat is created on first send |
| Chat | `/chat/:chatId` | Streaming replies with stop, message grouping, day dividers, timestamps, Markdown with copyable code blocks, edit last message, regenerate, thumbs up/down, read aloud, dictation, file attachments with progress, scroll-to-latest button, rename/delete |
| Voice call | `/call` | Animated orb, live captions, timer, mute, speaker, hang-up, mic-blocked handling |
| Goals | `/goals` | Progress cards, New goal dialog |
| Feed | `/feed` | Paged reads, "Ask about this" opens a chat with the question ready |
| Ideas | `/ideas` | Build (opens a chat and starts it) or dismiss |
| Library | `/library` | Server-side search, upload with progress, delete |
| Spaces | `/spaces` | Mini-app cards, New space dialog |
| Settings | `/settings` | Profile name, assistant name, voice, reply language, theme, notifications, sign out (when auth is on) |
| Login | `/login` | Placeholder sign-in, only active when auth is enabled |

Every data screen has a loading skeleton, an empty state, and an error state with **Try again**.

**Keyboard:** `Ctrl/⌘ + K` command palette (actions, pages, chats) ·
`Ctrl/⌘ + Shift + O` new chat · `/` focus the message box ·
`Enter` send, `Shift + Enter` new line · `Esc` closes dialogs.

**Accessibility:** a skip link, visible focus rings, ARIA roles for the log, menus,
dialogs, combobox, switches and progress bars, touch-friendly targets, contrast checked in
both themes, and `prefers-reduced-motion` turns animation off. The theme follows the device
until you pick one.

## Project structure

```
src/
├── main.jsx                 # Providers + router (basename = Vite base)
├── App.jsx                  # Routes, auth guard
├── config/
│   ├── env.js               # The only place that reads import.meta.env
│   └── app.js               # App name, routes, nav, limits, feature flags, shortcuts, defaults
├── i18n/
│   ├── en.js                # Every user-facing string
│   └── index.js             # t('chat.send'), t('goals.due', { date })
├── services/
│   ├── index.js             # `api`: picks the mock or rest adapter
│   ├── http/                # client, errors, SSE reader, WebSocket wrapper, token store
│   ├── rest/                # One file per domain: auth, chats, call, goals, feed, ideas, library, spaces, settings
│   └── mock/                # Same interface, in memory
│       └── fixtures/        # Sample data (never imported by components)
├── context/                 # Toast, Auth, Settings, Chats (shared chat list)
├── hooks/                   # useAsync, usePagedList, useHotkeys, useStickToBottom, speech hooks
├── components/              # Button, IconButton, Field, Modal, Menu, Toaster, Skeleton,
│   └── markdown/            #   StateMessage, AsyncContent, Avatar, Kbd, BossOrb, Icon…
├── layouts/                 # AppLayout, Sidebar, MobileTopBar, BottomNav, CommandPalette
├── features/
│   ├── chat/                # useChat, ChatPage, NewChat, ExistingChat, MessageList, MessageBubble, Composer…
│   └── call/                # CallScreen, useCallSession, Waveform
├── pages/                   # Goals, Feed, Ideas, Library, Spaces, Settings, Login, 404
├── styles/                  # variables.css (design tokens, light/dark), base.css
└── utils/                   # date, format, errors
```

Conventions:

- Each component keeps its own `.css` file next to it, with BEM-style class names.
- Colours, spacing, radii, type sizes, durations and z-indices are CSS variables in `styles/variables.css`.
- To add a language, copy `i18n/en.js` (e.g. `hi.js`) and register it in `i18n/index.js`.
- To add a screen, add a route in `config/app.js` and `App.jsx`, and a nav entry in `NAV_ITEMS` if needed.

More docs:

- [`docs/AUDIT.md`](docs/AUDIT.md): what was hardcoded or missing before the refactor, and what changed
- [`docs/screenshots/`](docs/screenshots/): desktop and mobile, light and dark

## Deployment

`.github/workflows/deploy.yml` builds on every push to `main` and publishes `dist/` to
GitHub Pages, copying `index.html` to `404.html` so deep links work. The site is served
at the root of **hackwithai.xyz**, so the workflow builds with `VITE_BASE: /`.

To use a real backend in production, add `VITE_API_BASE_URL` (and friends) to that
build step's `env`, or as repository variables.
