# B0SS

Web frontend. React 19 + Vite.

## Requirements

- Node.js 20+
- npm 10+

## Setup

```bash
npm install
cp .env.example .env.local   # optional, see below
```

## Environment variables

Read by Vite at build time. All are optional.

| Variable | Purpose |
| --- | --- |
| `VITE_API_BASE_URL` | Backend REST API base URL, ending in `/v1`. Empty in production = pre-launch mode (no requests are made). Empty in development = local in-memory API. |
| `VITE_VOICE_WS_URL` | WebSocket URL for voice calls. Defaults to the API URL with `ws(s)://` and `/voice`. |
| `VITE_AUTH_ENABLED` | `false` disables the sign-in guard. On by default with a backend. |
| `VITE_REQUEST_TIMEOUT_MS` | REST request timeout in ms (default `20000`). Streams are not affected. |
| `VITE_HELP_CENTER_URL` | External help center link in Settings → Help & Support. |
| `VITE_BASE` | Public path the site is served from (default `/`). |
| `VITE_USE_MOCKS` | Development only: force the local in-memory API on or off. |
| `VITE_MOCK_SEED` | Development only: `true` fills the local in-memory API with sample data. |

The backend API is specified in [`docs/API_CONTRACT.md`](docs/API_CONTRACT.md).
Frontend security notes are in [`docs/SECURITY.md`](docs/SECURITY.md).

## Run

```bash
npm run dev       # http://localhost:5173
```

## Build

```bash
npm run build     # output in dist/
npm run preview   # serve dist/ on http://localhost:4173
```
