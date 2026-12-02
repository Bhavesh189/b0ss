# B0SS — AI Bug Bounty Agent

B0SS is an AI bug bounty hunter that works like a real security researcher, not a
script. You give it a target; it plans the hunt itself, follows the leads it finds,
and works through recon, detection, verification and reporting — while remembering
you, your programs and your past hunts.

**Status: pre-launch.** The frontend is live at https://hackwithai.xyz and the
backend is built and tested locally. The backend goes live once an AI key, a
database and a host are connected (see [Go-live checklist](#go-live-checklist)).

## What B0SS does

- **Non-scripted hunting** — the agent plans each hunt itself, chooses its own
  tools, follows leads, and asks you when it needs something (a login, a decision,
  an approval). No predefined playbooks.
- **Full-strength toolset** — web search and fetch, a headless browser, sandboxed
  command execution for recon tooling, file read/write in its own workspace, and
  Markdown → PDF report generation.
- **One guardrail: scope** — it only tests targets in scope of a program you are
  enrolled in, or assets you have verified you own, and it respects each program's
  rules and rate limits. That keeps your HackerOne / Bugcrowd accounts safe.
- **Memory like a teammate** — short-term context with automatic compaction, plus
  long-term memory of facts, preferences and decisions. Before acting it looks back
  at past hunts, jobs and memory, so it never redoes or contradicts earlier work.
- **Sub-agents** — the main agent spawns recon, analysis and report-writer
  sub-agents and folds their results back into the hunt.
- **Server-side hunts** — a hunt keeps running on the backend even if you close
  the tab. Reopen it and the hunt replays its events and continues live.
- **Armory** — HackerOne and Bugcrowd connect with official API tokens only
  (never platform passwords). Tokens are encrypted at rest (AES-256-GCM) and never
  shown again. Programs, scopes and your reports sync from the platforms.
- **Secure Vault requests** — when the agent needs a login or secret, it asks
  through a secure card. You enter the secret there; the agent only ever uses it
  by reference, never sees it in prompts or logs.
- **Approvals** — consequential actions pause for your Approve / Deny inside the hunt.
- **Per-user workspace** — each user gets their own backend workspace for hunt
  files, reports and notes; files the agent shares appear in the Library.
- **Scheduling & notifications** — scheduled hunts and watchers, in-app
  notifications when a hunt finishes or fails, and a Feed the agent writes from
  your activity.
- **Voice & avatar** — a 3D hacker avatar that lip-syncs, stays alive, and shows
  what it is doing (Searching, Scanning, Writing report…), plus free voices only
  (device voices + open-source Kokoro / Piper TTS).
- **Easy sign-in** — email + password, **Sign in with Google** (when a Google client
  id is configured), or **Continue as guest**: one guest account per device (per
  browser, really — clearing site data makes a new guest). A guest can hunt right
  away and later save the account with email or Google, keeping everything.
- **Simple, calm UI** — clean light and dark themes with nine colour themes,
  resizable sidebar, full Settings (account, connectors, wallet, Armory,
  permissions, data controls, voice & avatar, help, legal), fully responsive.

## Security model

The **platform** is hardened (OWASP ASVS L2, per-resource authorisation, encrypted
credentials, SSRF guards, sandboxed job execution, audit log — see
`backend/docs/SECURITY.md`). The **agent's hunting power is not restricted** — it is
built to replace manual bug bounty hunters. The only limit is scope, above.

## Repo layout

```
frontend/   React + Vite app (deployed to GitHub Pages → https://hackwithai.xyz)
backend/    Node.js + Express API + agent + durable job worker (see backend/README.md)
```

## Frontend

```bash
cd frontend
npm install
npm run dev        # http://localhost:5173
npm run build      # production build
```

Set `VITE_API_BASE_URL` to the backend (e.g. `http://localhost:18080/v1`) to run
against a real backend; leave it empty for the pre-launch shell with clean empty
states. Full API contract: `frontend/docs/API_CONTRACT.md`.

## Backend

```bash
cd backend
cp .env.example .env   # fill in MongoDB URI, AI provider, encryption key
npm install
npm test               # 31 tests against a self-built mock LLM + mock platforms
npm start              # API on :18080
npm run worker         # durable hunt worker (separate process)
```

MongoDB holds account data only (users, settings, sessions, encrypted Armory
credentials, wallet, permissions). Hunts, messages, memory, activity, jobs and files
live in a separate per-user storage layer (filesystem by default, S3-compatible
driver optional) — see `backend/docs/ARCHITECTURE.md`. The filesystem driver needs
a persistent disk on the host; ephemeral filesystems lose data.

## Payments, limits, autopilot, hybrid AI

Token packs (Razorpay or Stripe), per-user and platform spending limits, HackerOne/Bugcrowd
autopilot with approval cards, in-chat Connect / Secure Vault cards, and the laptop AI relay
are described in [`backend/docs/PAYMENTS_AND_LIMITS.md`](backend/docs/PAYMENTS_AND_LIMITS.md).
`relay/` is the laptop AI relay (`npm test`).

## Go-live checklist

- [ ] MongoDB Atlas URI (via secure link)
- [ ] AI API key + provider/model — any OpenAI-compatible API (via secure link)
- [ ] Host with a persistent disk for the backend (Railway / Render / VPS — not Vercel)
- [ ] Set `VITE_API_BASE_URL` (and `VITE_VOICE_WS_URL`) as repository variables
- [ ] Optional: Kokoro / Piper TTS sidecars, Razorpay / Stripe for wallet top-ups
