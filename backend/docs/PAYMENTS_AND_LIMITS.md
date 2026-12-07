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
| `PLATFORM_MONTHLY_BUDGET_USD` | `10` | Whole-platform AI spend cap per month (estimated); `0` = no cap |
| `AGENT_TOKEN_BUDGET_PER_HUNT` | `400000` | Max tokens one hunt turn may use |
| `AI_PRICE_TABLE` | built in | JSON `{"model":{"input":0.3,"output":2.5}}`, USD per 1M tokens |
| `ADMIN_EMAILS` | – | Admins are never charged and see Admin → Usage |

Order of checks before every call: platform budget → admin bypass →
free allowance + bought tokens. There is **no daily cap** (Bhavesh,
2026-12-07): anyone with a bought or admin-granted balance may use their
whole balance in one day. A blocked call answers **402 `budget_exceeded`**
with `details.reason` = `no_tokens` (UI shows "Buy tokens") or
`platform_budget`. It never signs the user out.

Lifetime free-token caps (production mode; Admin → Platform editable):
guest 20,000 tokens total, free Google/email user 50,000 tokens total,
25,000 tokens per unpaid message. Admins are unlimited.

## 2. Token packs (pay ₹X, get Y tokens)

One-time payments only, no subscriptions. Tokens are credited **only** by the
signature-verified webhook (amount and currency re-checked, credited once).

`TOKEN_PACKS` (optional, JSON, price in paise) — placeholders until you set real prices:

```json
[{"id":"starter","tokens":250000,"price":9900},{"id":"hunter","tokens":1500000,"price":49900,"badge":"Popular"},
 {"id":"pro","tokens":5000000,"price":149900},{"id":"elite","tokens":15000000,"price":399900,"badge":"Best value"}]
```

### Manual UPI (no payment gateway)

There is no Stripe/Razorpay/webhook. `PAYMENT_PROVIDER=manual_upi` (the default;
`off` hides buying). `UPI_ID` (default `6376417976@ibl`) and `UPI_PAYEE_NAME`
(`B0SS`) build the UPI link `upi://pay?pa=…&pn=B0SS&am=<amount>&cu=INR&tn=<order ref>`.
Only the UPI ID is ever shown — never bank details.

1. User picks a pack → `POST /v1/wallet/topups {packId, region}` → order `B0SS-XXXXXXXX`,
   status `awaiting_payment`, QR / "Open UPI app" link with the exact amount.
   India only for now: any other `region` → `403 region_unavailable` (the Wallet shows
   prices converted to the user's currency, marked approximate, and "payments from outside
   India are coming soon"). Rates: `FX_RATES_URL`, refreshed every 12 h, fallback table built in.
2. User pays, then `POST /v1/wallet/topups/:id/submit {utr}` with the 12-digit UPI
   transaction ID → `pending_review`. Bad format → 400, UTR already used → `409 duplicate_utr`.
   The user gets a notification in their saved language (fixed text, zero AI tokens).
3. Admin → Payments: check the bank for that UTR + amount, then Approve (tokens credited
   exactly once, atomic) or Reject (polite notice, ask Support). Each decision is logged
   with the admin and time (`payment_approved` / `payment_rejected` in the activity log).
4. Refunds are manual (send the money back by UPI, then Reject/adjust).

Test mode still closes top-ups for non-admins (`403 test_mode`).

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
