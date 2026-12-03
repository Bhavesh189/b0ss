# B0SS

**An AI bug bounty agent that hunts the way a researcher does.**
Give it a target or a program. It plans the hunt, runs recon, follows leads, proves what it finds and writes the report, and it stays inside the program's scope the whole time.

Live at **[hackwithai.xyz](https://hackwithai.xyz)** · built by HackWithAI

<p align="center">
  <img src="docs/screenshots/desktop-hunt.png" alt="A hunt in B0SS on a laptop: the chat in the middle, the B0SS panel with live steps on the right" width="860">
</p>

---

## Why this exists

Bug bounty work is mostly patience. Before you find anything interesting you've spent hours on the same routine: mapping subdomains, probing hosts, reading headers, checking TLS, taking notes, re-reading the program rules to be sure a host is in scope, and then turning all of it into a report a triager will accept.

Most "AI security" tools take one of two shortcuts. Some are scanners with a chat box bolted on: a fixed playbook that runs top to bottom whatever it finds. Others are chatbots that will happily suggest testing things you have no permission to touch.

B0SS takes neither shortcut:

- **It isn't scripted.** The agent decides its next step from what it has just seen, the way you would. A redirect to an unexpected host, an exposed admin path or a header that shouldn't be there becomes a lead it follows, or a goal it comes back to later.
- **It only tests what you may test.** Every tool call is checked against the scope of a program you've linked in Armory (HackerOne, Bugcrowd) or a domain you've proven you own. Out-of-scope targets and internal addresses are refused before any request goes out. This is the one rule the agent can't change.
- **It remembers.** Past hunts, findings and preferences are kept per user, and the agent looks them up before acting, so it doesn't repeat work or contradict itself.

## What it does

| | |
|---|---|
| **Plans and hunts on its own** | Recon → detection → verification → report, with tools picked step by step. Hunts run on the server, so closing the tab doesn't stop them. |
| **Live steps** | The side panel shows each step as it happens ("Probing api.example.com", "Checking TLS…"), with a spinner while it runs and a tick when it's done. Steps are saved with the hunt. |
| **Armory** | Connect HackerOne and Bugcrowd with their official API tokens, never your password. Tokens are encrypted at rest (AES-256-GCM) and never shown again. |
| **Asks when it needs you** | A Connect or Secure Vault card appears above the input box when a hunt needs a platform or a secret: one card per platform, with Connect or Ignore. The hunt picks up again once you connect. |
| **Sub-agents, goals, schedules** | The agent can hand work to helper agents, set itself goals for leads it can't finish now, and schedule follow-ups. Every goal shows which agent created it. |
| **Library and War Room** | Every report, log and file the agent writes lands in Library (reports in Markdown too). War Room shows how findings chain together as a graph, coloured by severity, with the proof one click away. |
| **Feed** | Once a report is publicly disclosed, and never before, it can appear in the Feed under the agent's name. |
| **Voice calls** | Talk to B0SS hands-free in any language. What you say is written down in the language and script you spoke (Hindi in Devanagari, never translated). On capable devices listening and English speech run on your own machine; everywhere else the best voice the browser has (Edge's Natural voices first). Idle calls hang up on their own. |
| **Replies and reactions** | Reply to a specific message or react to it; B0SS reacts back now and then, when it fits. |
| **Accounts** | Email and password, Sign in with Google, or continue as a guest and upgrade later without losing anything. |

<p align="center">
  <img src="docs/screenshots/mobile-home.png" alt="B0SS home screen on a phone" width="260">
  &nbsp;&nbsp;
  <img src="docs/screenshots/mobile-hunt.png" alt="A hunt on a phone" width="260">
</p>

## How it works

```
 Browser (React + Vite, GitHub Pages)
   │  HTTPS + Server-Sent Events + WebSocket (voice)
   ▼
 Caddy (TLS) ──► B0SS API  (Node 20 + Express, Docker, Oracle Cloud VM)
                   │
                   ├─ Agent loop ── plan → one tool → observe → repeat
                   │     tools: web search, DNS, subdomains (CT logs), port scan,
                   │            HTTP probe, TLS check, fetch, ownership proof,
                   │            memory, files, reports, sub-agents, schedules
                   │     every network tool passes the scope check first
                   │
                   ├─ Job worker ── durable queue in MongoDB; one hunt at a time,
                   │                the rest wait in line (first come, first served)
                   │
                   ├─ Per-user workspace on disk ── chats, steps, memory, files
                   │
                   └─ MongoDB Atlas ── accounts, settings, jobs, billing only
                         │
                         ▼
                   Meta Muse Spark API (OpenAI-compatible) for the model
```

A few design choices worth knowing:

- **The database only holds accounts.** Chats, memory, hunt logs and files live in a per-user folder on the server. Account data stays small and easy to protect, and each user's work is physically separate.
- **One hunt runs at a time.** The server is a small always-on VM. Hunts queue instead of fighting for memory, and tools inside a hunt run one after another. A waiting user sees their place in line.
- **Light tools on a small machine.** No nmap, nuclei or Burp on a 1 GB box. B0SS uses its own lean versions (a common-ports scanner, an HTTP prober that reports missing security headers and cookie flags, CT-log subdomain discovery) that do the same jobs in a few megabytes.
- **Every token is metered.** Each model call is recorded from the provider's own usage numbers (input, output and reasoning), including the short memory update after a hunt and calls made by sub-agents. The user's balance is charged and the admin dashboard shows cost against revenue.

## Tech stack

- **Frontend:** React 19, Vite, React Router, plain CSS with theme variables (light/dark × nine colour themes), Radix primitives, Lucide icons. Hosted on GitHub Pages behind Cloudflare DNS.
- **Backend:** Node 20, Express, Mongoose, zod validation, argon2id passwords, JWT access tokens with rotating refresh tokens, helmet, CORS allow-list, rate limits.
- **Data:** MongoDB Atlas (accounts, billing, jobs) plus per-user filesystem storage on the VM.
- **AI:** Meta Muse Spark (`muse-spark-1.3`) over the OpenAI-compatible API, with retries and a fallback model.
- **Hosting:** Oracle Cloud Always Free VM (Ubuntu, Docker, 3 GB swap, auto-restart), Caddy for HTTPS at `api.hackwithai.xyz`.
- **Tests:** `node:test` across the backend (in-memory MongoDB, a mock LLM, mock HackerOne/Bugcrowd) and the frontend (pure logic plus server-rendered screen checks), and Playwright scripts for layout checks.

## Payments

B0SS sells **token packs**, not subscriptions:

| Pack | Price | Tokens |
|---|---|---|
| Starter | ₹99 | 200,000 |
| Hunter | ₹499 | 1,000,000 |
| Pro | ₹1,499 | 3,000,000 |
| Elite | ₹3,999 | 9,000,000 |

Payment is by **UPI, in India, verified by hand**. There's no payment gateway yet:

1. The user picks a pack and gets a UPI QR with the exact amount and a **Payment ID** (`PAY-XXXXXX`) in the UPI note.
2. After paying, they enter the 12-digit UTR from their UPI app.
3. The payment shows up in **Admin → Payments** with the Payment ID, UTR, account, amount and time. Once it's matched against the bank, Approve credits the tokens exactly once. A UTR can never be used twice.

Users outside India can use B0SS and its free messages. Paid packs show "coming soon" for them. While the platform is in Test mode, top-ups are closed.

## Running it locally

```bash
# backend
cd backend
cp .env.example .env        # fill in the values (see below)
npm ci
npm test                    # in-memory MongoDB + mock LLM, no keys needed
npm run dev                 # API on http://localhost:8080

# frontend
cd frontend
npm ci
VITE_API_BASE_URL=http://localhost:8080/v1 npm run dev
```

### Environment

Names only; values never go in the repo. The full commented list is in `backend/.env.example`.

- **Core:** `NODE_ENV`, `PORT`, `PUBLIC_API_URL`, `CORS_ORIGINS`, `DATA_DIR`
- **Database:** `MONGODB_URI`
- **Secrets:** `JWT_SECRET`, `ENCRYPTION_KEY` (32 bytes; encrypts Armory tokens, never change it), `URL_SIGNING_SECRET`
- **AI:** `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`, `AI_FAST_MODEL`, `AI_FALLBACK_MODEL`, `AI_REASONING_EFFORT`
- **Admin:** `ADMIN_EMAILS` (owners; admin also needs a Google-verified sign-in)
- **Sign-in:** `GOOGLE_CLIENT_ID`
- **Payments:** `PAYMENT_PROVIDER=manual_upi`, `UPI_ID`, `UPI_PAYEE_NAME`, `TOKEN_PACKS` (optional override)
- **Voice (optional, off by default):** `STT_PROVIDER`, `STT_BASE_URL`, `STT_API_KEY`, `STT_MODEL`, `TTS_PROVIDER`, `TTS_BASE_URL`, `TTS_API_KEY`, `TTS_MODEL`, `TTS_VOICE`
- **Limits:** `MAX_CONCURRENT_HUNTS`, `AGENT_TOKEN_BUDGET_PER_HUNT`, `PLATFORM_MONTHLY_BUDGET_USD`, `GUEST_MESSAGE_LIMIT`
- **Frontend build:** `VITE_API_BASE_URL`, `VITE_VOICE_WS_URL`, `VITE_GOOGLE_CLIENT_ID`

## Deployment

- **Frontend:** a push to `main` runs the GitHub Actions workflow, which builds `frontend/`, writes static HTML for every route (so `/legal/*` and app routes load directly with their own titles and meta), and publishes to GitHub Pages on `hackwithai.xyz`.
- **Backend:** a Docker image runs on the Oracle VM under `/opt/b0ss`, restarts automatically and keeps data in `/opt/b0ss/data`. Caddy terminates TLS for `api.hackwithai.xyz`. Secrets live in a root-only `.env` on the VM and are set with a helper script that reads from stdin, so they never reach the shell history.
- **Health:** `GET https://api.hackwithai.xyz/health` reports the API, database and AI provider. Admin → Server health shows memory, swap, disk, the hunt queue, restarts and recent errors.

## Security

The platform is built so nobody can take over its resources: per-resource authorisation on every route, encrypted credentials, SSRF guards that block private and metadata addresses, signed download links, strict CSP and HSTS, rate limits on sign-in and messaging, audit and activity logs (event metadata only, never message contents). Admin rights need both the owner list and a Google-verified email, and the server re-checks them on every request.

The agent's hunting ability isn't watered down. The one hard limit is **scope**: only targets in a linked program's scope, or domains the user has verified with a DNS TXT record or a file, and always within the program's rules. See `backend/docs/SECURITY.md` and `backend/docs/PERSONAL_DATA.md`.

## Project layout

```
frontend/   React app (pages, features, layouts, services, i18n, tests)
backend/    API, agent loop, tools, job worker, storage, tests
docs/       screenshots for this README
```

## Changelog

**2026-12-03**
- Calls: B0SS hears the whole sentence in any language. On-device Silero VAD + Whisper (Handy-style), Hindi/Hinglish recogniser in `hi-IN`, ~1.7 s end-of-turn, captions in the spoken script, optional server Whisper. More human voices: Kokoro on the device for English, Edge Natural voices first, sentence-by-sentence delivery, nothing like links or code read out.
- Payments: Razorpay and Stripe removed. Manual UPI with a Payment ID in the UPI note, UTR submission and admin approval that credits once. India only for now.
- Token packs repriced so every pack covers the worst-case model cost with a margin. Every billed token is charged to the user, including reasoning, the after-hunt memory call and sub-agents. Admin shows profit in ₹ per user and overall.
- Admin: Test / Production mode with editable message limits, grant or revoke admins, read-only server health, payment search by Payment ID, UTR or email. Fixed a crash on the Platform tab.
- Hunting tools: web search with no API key, subdomain discovery, DNS, a light port scanner, HTTP probing, TLS checks and proof of domain ownership, all scope-checked and run one at a time.
- Backend moved from Render to an always-on Oracle Cloud VM at `api.hackwithai.xyz`, with a first-come-first-served hunt queue.
- Chat: Connect cards above the input box (one per platform), several messages while B0SS replies, replies to a specific message, a visible bubble for every B0SS message, and the whole page no longer scrolls, only the chat does.
- Interface: wider side panel with the name and a live status under the avatar, new Hide and War Room icons, a cleaner input bar (attach on the left, mic on the right, Send appears as you type), roomier desktop Settings, no recent-hunts list on Home.
- SEO: titles and descriptions per page, canonical URLs, Open Graph and Twitter cards, JSON-LD, `robots.txt` and `sitemap.xml`. Private app pages are `noindex`.
- Voice: a male browser voice by default, captions in sync with speech, a "Play sample" button, auto hang-up always on.

**2026-12-02**
- Guest login, Google sign-in, profile photos, admin analytics and an inbox for support messages.
- The avatar: a hooded bot that idles, works at a laptop and celebrates findings, plus live step cards and a real Previous Hunts sidebar.
- Goals, Feed, Library and War Room. Legal pages rewritten in plain language to match the data actually collected (India DPDP Act).
- Voice calls with turn-taking, barge-in and echo protection.

**2026-12-01**
- First version: the B0SS interface, the backend with its agent loop, memory and sub-agents, and the domain switch to hackwithai.xyz.

---

B0SS is for **authorised security testing only**. Use it on programs you're enrolled in and on assets you own.
