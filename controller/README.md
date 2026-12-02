# B0SS laptop controller

Always-on helper that lets the Admin page (`/admin` on hackwithai.xyz) **start, stop
and restart** the B0SS server running on a laptop with Docker Compose, and stream its logs.
It keeps running while B0SS itself is stopped, so the website always has something to
send "start" to. When the laptop is off, nothing can start it — the page says "Laptop offline".

```
browser ──https──> control.hackwithai.xyz ──Cloudflare tunnel──> controller:8090
                                                                     │ docker compose (fixed args)
                                                                     ▼
                                                          b0ss project: api + kokoro
```

## API
All routes except `/health` need `Authorization: Bearer <control token>`.

| Route | What |
| --- | --- |
| `GET /health` | `{ok:true}` — liveness only, no data |
| `GET /v1/status` | state (`on`/`off`/`starting`/`stopping`/`restarting`/`docker_unavailable`), API health, containers, last action |
| `POST /v1/actions/start` · `stop` · `restart` | 202, runs `docker compose up -d --build --remove-orphans` / `down` / `restart` |
| `GET /v1/logs?service=all\|api\|kokoro\|controller&tail=300&follow=1` | SSE `event: line` `{service,text}` (masked) |

## Security
- **Control token** from `POST /v1/admin/control-token` on the B0SS API (admins only). HS256 with a
  key derived from `JWT_SECRET` (`HMAC-SHA256(JWT_SECRET, "b0ss-control-token-v1")`), `iss=b0ss`,
  `aud=b0ss-control`, `typ=control`. Normal access tokens are refused here, and control tokens are
  refused by the API.
- The token's email must be in **`ADMIN_EMAILS`**. Empty = everyone denied.
- `CONTROL_TOKENS_VALID_AFTER=<unix seconds>` revokes every token issued before that moment.
- Fixed allow-list of actions and log services; docker is spawned without a shell.
- CORS + Origin check: only `CONTROL_ALLOWED_ORIGINS` (default `https://hackwithai.xyz`).
- Rate limits per client IP (`CF-Connecting-IP`): 120 req/min, 6 actions/min, 20 failed auths / 15 min.
- Port published on `127.0.0.1` only. Log lines are scrubbed of every secret value from `.env`,
  bearer tokens, JWTs, URI passwords and `key=value` secrets before leaving the laptop.
- It mounts the Docker socket, so treat it like admin access to the laptop's Docker.

## Run / test
Zero npm dependencies. `npm test` (fake docker runner). In the laptop kit it runs as a container
(`control/docker-compose.yml`, image `docker:27-cli` + Node).
