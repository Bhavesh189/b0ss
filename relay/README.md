# B0SS AI relay

Tiny zero-dependency Node server that runs on the laptop (in the laptop kit's
`docker-compose.yml`). While the laptop is on, the main B0SS server on Render sends
its AI calls here so they use the laptop's paid `AI_API_KEY`; when it's off, Render
uses its own key (see `backend/docs/PAYMENTS_AND_LIMITS.md`).

- `POST /ai/v1/chat/completions` → `AI_BASE_URL/chat/completions` (JSON or SSE stream, piped as-is)
- `GET /ai/v1/health` → `{ok:true}`
- Every request needs `x-relay-token: $AI_RELAY_TOKEN` (≥ 32 chars, constant-time compare);
  20 wrong tokens from one IP → locked out 15 min.
- Body limit `RELAY_MAX_BODY_BYTES` (2 MB), `RELAY_RATE_PER_MIN` (120), no prompt logging
  (only method, path, status, time). Nothing else is forwarded.

`npm test` runs the tests with a fake upstream.
