# B0SS — personal assistant frontend

The frontend for **B0SS**, a personal AI assistant web app: chat, voice calls, goals,
a personal feed, ideas, a file library, mini-app "spaces" and settings.

Built with **React + Vite** and **plain CSS** (no UI framework). There is no backend yet:
every screen reads from a mock API layer, so the UI works end to end today and can be
pointed at a real Node.js API later without touching the components.

## Getting started

Requires Node.js 18 or newer.

```bash
npm install
npm run dev       # http://localhost:5173
npm run build     # production build into dist/
npm run preview   # serve the production build
```

## What's inside

| Screen | Route | Notes |
| --- | --- | --- |
| Chat | `/`, `/chat/:chatId` | Message bubbles, streamed replies, typing indicator, simple markdown (bold, inline code, code blocks, lists), copy / read aloud / like actions, file attach chips, dictation toggle, stop button |
| New chat | `/chat/new` | Greeting with one-tap starter prompts |
| Voice call | `/call` | Full-screen call with animated orb, live waveform, captions, timer, mute, speaker and hang-up |
| Goals | `/goals` | Goal cards with status, progress and next step |
| Feed | `/feed` | Short personalised reads |
| Ideas | `/ideas` | Suggestions the assistant can build |
| Library | `/library` | Searchable list of files |
| Spaces | `/spaces` | Mini-apps made by the assistant |
| Settings | `/settings` | Profile, assistant name, voice picker, reply language, light / dark theme, notifications |

Desktop gets a sidebar (main sections + side chats). On mobile the sidebar becomes a
slide-in drawer and a bottom tab bar appears.

## Folder structure

```
src/
├── main.jsx               # App entry: router + settings provider
├── App.jsx                # All routes
├── styles/
│   ├── variables.css      # Design tokens + light / dark themes
│   └── base.css           # Reset, typography, shared utility classes
├── context/
│   └── SettingsContext.jsx  # Theme, names, voice etc. (saved to localStorage)
├── services/
│   ├── api.js             # ⬅ the only file that talks to the backend
│   └── mockData.js        # Sample data used until the backend exists
├── hooks/
│   ├── useAsync.js        # Load data with loading / error state
│   └── useChat.js         # Messages, sending, streaming, stop
├── layouts/               # AppLayout, Sidebar, MobileTopBar, BottomNav
├── components/            # Small reusable pieces: Icon, BossOrb, Button, Toggle…
├── features/
│   ├── chat/              # ChatPage, MessageList, MessageBubble, Composer…
│   └── call/              # CallScreen, Waveform, useCallSession
├── pages/                 # Goals, Feed, Ideas, Library, Spaces, Settings, 404
└── utils/                 # date helpers, tiny markdown renderer
```

Each component keeps its own `.css` file next to it, with BEM-style class names
(`message__bubble`, `goal-card__title`) so styles never leak between components.

## Connecting the backend

All data goes through `src/services/api.js`. To switch from mock data to a real API:

1. Copy `.env.example` to `.env` and set `VITE_API_BASE_URL` (for example `http://localhost:4000`).
2. In `api.js`, replace the body of each function with a call to the `request()` helper,
   e.g.

   ```js
   export async function getGoals() {
     return request('/api/goals');
   }
   ```

3. For chat, `sendMessage({ text, onChunk, signal })` should read the reply as a stream
   (Server-Sent Events or a `fetch` body reader) and call `onChunk` for every piece of
   text. The UI already renders partial replies and supports cancelling via `signal`.
4. For voice, wire your realtime voice provider into `features/call/useCallSession.js`
   and set `phase` (`connecting` / `listening` / `speaking` / `ended`) from its events.

The shapes in `mockData.js` are the contract the backend should return.

## Theming

Colours live only in `src/styles/variables.css`. The active theme is set as
`data-theme="light" | "dark"` on `<html>`, so adding a new theme is just a new block of
variables.

## Screenshots

Screenshots go in [`docs/screenshots`](docs/screenshots).
