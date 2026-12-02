# Payments, spending limits, platform autopilot and hybrid AI

What the server needs (Render → b0ss → Environment) for the phase-2 features.
Nothing here is required for B0SS to run: each feature turns itself off honestly
when its settings are missing.

## 1. Spending control (always on)

Every AI call is metered from the provider's own token counts (`usage` in the
response) into `usageevents` (metadata only, 400-day TTL) and `usagecounters`.

| Variable | Default | What |
| --- | --- | --- |
| `FREE_MONTHLY_TOKENS` | `100000` | Free tokens each account gets per calendar month (UTC) |
| `USER_DAILY_TOKEN_CAP` | `3000000` | Abuse guard: max tokens per user per day, even with paid tokens |
| `PLATFORM_MONTHLY_BUDGET_USD` | `10` | Whole-platform AI spend cap per month (estimated); `0` = no cap |
| `AGENT_TOKEN_BUDGET_PER_HUNT` | `400000` | Max tokens one hunt turn may use |
| `AI_PRICE_TABLE` | built in | JSON `{"model":{"input":0.3,"output":2.5}}`, USD per 1M tokens |
| `ADMIN_EMAILS` | – | Admins are never charged and see Admin → Usage |

Order of checks before every call: platform budget → admin bypass → daily cap →
free allowance + bought tokens. A blocked call answers **402 `budget_exceeded`**
with `details.reason` = `no_tokens` (UI shows "Buy tokens"), `daily_cap` or
`platform_budget`. It never signs the user out.

## 2. Token packs (pay ₹X, get Y tokens)

One-time payments only, no subscriptions. Tokens are credited **only** by the
signature-verified webhook (amount and currency re-checked, credited once).

`TOKEN_PACKS` (optional, JSON, price in paise) — placeholders until you set real prices:

```json
[{"id":"starter","tokens":250000,"price":9900},{"id":"hunter","tokens":1500000,"price":49900,"badge":"Popular"},
 {"id":"pro","tokens":5000000,"price":149900},{"id":"elite","tokens":15000000,"price":399900,"badge":"Best value"}]
```

### Stripe (primary)

Stripe is B0SS's payment provider. With `PAYMENT_PROVIDER` left empty the server
uses Stripe whenever it is configured; Razorpay is only picked when Stripe is not.

1. Stripe Dashboard → stay in **Test mode** first → Developers → API keys → copy the secret key (`sk_test_…`).
2. Developers → Webhooks → Add endpoint `https://b0ss.onrender.com/v1/payments/webhook/stripe`,
   events `checkout.session.completed` and `checkout.session.async_payment_succeeded`.
   Copy the endpoint's signing secret (`whsec_…`).
3. Render → b0ss → Environment: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`
   (optionally `PAYMENT_PROVIDER=stripe` to pin it). Save; Render redeploys.
4. Buy the smallest pack with test card `4242 4242 4242 4242` and check the tokens arrive.
   Then repeat steps 1–3 with live keys and a live-mode webhook.

Card details are entered on Stripe's hosted Checkout page and never reach B0SS.
Tokens are credited only after the signed webhook arrives.

### Razorpay (optional backup)

Kept as a fallback, not required. Used only when Stripe is not configured, or when
`PAYMENT_PROVIDER=razorpay` is set explicitly.

1. Razorpay Dashboard → **Test mode** → Settings → API Keys → Generate.
2. Settings → Webhooks → Add: URL `https://b0ss.onrender.com/v1/payments/webhook/razorpay`,
   events `payment.captured` and `order.paid`, set a webhook secret.
3. Render env: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`.

`FRONTEND_URL` (default `https://hackwithai.xyz`) is where Stripe sends people back.
With neither provider set, the Wallet shows "Payments are not set up yet".

## 3. Platform autopilot (HackerOne + Bugcrowd)

Uses the tokens linked in Armory. Tools: `find_programs`, `draft_platform_report`
(scope-checked), `submit_platform_report` (always an approval card),
`report_status`, `draft_triage_reply`, `request_platform_connect`.

What the official hacker APIs allow (checked 2026-12-02):

- **HackerOne** — `POST /v1/hackers/reports` files a report; activities are read back.
  There is **no hacker API to post a comment/reply**, so replies are drafts the user sends on HackerOne.
- **Bugcrowd** — `POST /v1/submissions?draft=true` creates a **draft** only (final submit happens
  on bugcrowd.com) and needs the `write:draft_submissions` scope, which Bugcrowd Researcher Success
  enables on request. No reply endpoint either.

Because no reply can be sent through the APIs, there is no "auto-send replies" switch: it would
do nothing. When a platform adds a reply API, the approval-per-reply flow is the place to add it.

| Variable | Default | What |
| --- | --- | --- |
| `PLATFORM_POLL_MINUTES` | `15` | How often filed reports are checked for triage activity |
| `RESEND_API_KEY`, `EMAIL_FROM` | – | Optional: email on a triage reply (in-app notification always) |

Missing platform → tools answer `platform_not_connected` → the agent calls
`request_platform_connect` → a "Connect Bugcrowd" card opens the Armory dialog in the chat
(or on the call screen). The card can only be resolved by a verified link; the waiting hunt
then resumes by itself. Guests are asked to continue with Google first.

## 4. Hybrid AI: laptop relay first, Render key as backup

| Variable | What |
| --- | --- |
| `AI_RELAY_URL` | e.g. `https://api.hackwithai.xyz/ai/v1` (laptop relay through the Cloudflare tunnel) |
| `AI_RELAY_TOKEN` | Same 48-char value as in the laptop `.env` |

Relay health is checked at most every 30 s (2 s timeout). Up → calls go to the relay. Any
connection error, timeout, 5xx, 429 or auth failure marks it down and the same call goes to
`AI_BASE_URL`/`AI_API_KEY` with the normal retry + model fallback. Metering and budgets apply
to both. `/health` shows `"ai_relay": "up" | "down" | "off"`; usage records carry `route`
(`relay`/`direct`) and Admin → Usage shows the split. The relay itself lives in `relay/`.
