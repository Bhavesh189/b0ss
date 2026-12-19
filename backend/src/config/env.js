/**
 * Environment configuration.
 *
 * Every setting the server reads lives here, parsed and validated once at
 * start-up. If something required is missing we fail fast with a clear message
 * instead of crashing later in the middle of a request.
 *
 * Optional integrations (AI provider, TTS, payments, connectors) are simply
 * "not configured" when their variables are empty — the matching endpoints then
 * answer with an honest "unavailable" error instead of faking anything.
 */
import { z } from 'zod';

const bool = (fallback) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? fallback : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const int = (fallback) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? fallback : Number.parseInt(v, 10)))
    .pipe(z.number().int());

const str = (fallback = '') => z.string().optional().transform((v) => (v === undefined ? fallback : v));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(8080),
  // Public URL of this API including /v1, used to build signed download links.
  PUBLIC_API_URL: str('http://localhost:8080/v1'),
  CORS_ORIGINS: str('https://hackwithai.xyz,http://localhost:5173'),
  TRUST_PROXY: int(1),
  LOG_LEVEL: str('info'),

  // --- Database (account-level data only) ---
  MONGODB_URI: str(''),

  // --- Per-user storage (hunts, messages, memory, files, activity) ---
  STORAGE_DRIVER: z.enum(['fs']).default('fs'),
  DATA_DIR: str('./data'),
  USER_QUOTA_BYTES: int(1024 * 1024 * 1024),
  // Host-side path of DATA_DIR, for the hunt sandbox ONLY. The api talks to
  // the host's Docker daemon, so a sandbox `-v` source is resolved on the
  // host: when the api runs in a container (Oracle: /data is a bind mount of
  // /opt/b0ss/data), the container path does not exist on the host and the
  // sandbox would mount an empty dir. Set to the host path (e.g.
  // /opt/b0ss/data) on such hosts; empty anywhere else (dev, tests).
  HOST_DATA_DIR: str(''),

  // --- Auth ---
  JWT_SECRET: str(''),
  ACCESS_TOKEN_TTL_SECONDS: int(60 * 60 * 24 * 7),
  SESSION_TTL_DAYS: int(30),
  AUTH_ENABLED: bool(true),

  // --- Admin ---
  // Comma-separated owner emails allowed to use /admin (matched against the
  // Google-verified address only — see lib/controlToken.js isAdminUser).
  // Empty = nobody is an owner (the Admin page stays hidden).
  ADMIN_EMAILS: str(''),

  // --- Encryption for Armory credentials, vault secrets and connector tokens ---
  // 32 bytes as base64 or hex. Several keys can be given as "1:<key>,2:<key>"; the
  // highest version encrypts, every listed version can still decrypt (rotation).
  ENCRYPTION_KEY: str(''),
  // Signs short-lived download URLs.
  URL_SIGNING_SECRET: str(''),

  // --- AI provider (any OpenAI-compatible chat completions API) ---
  AI_BASE_URL: str(''),
  AI_API_KEY: str(''),
  AI_MODEL: str(''),
  // Cheaper model for small jobs (titles, memory extraction, summaries). Falls back to AI_MODEL.
  AI_FAST_MODEL: str(''),
  // Optional extra model tried when the main ones are overloaded (e.g. gemini-3.5-flash)
  AI_FALLBACK_MODEL: str(''),
  // Optional reasoning depth sent as `reasoning_effort` (Meta Muse Spark: minimal | low |
  // medium | high | xhigh | max). Empty = not sent (provider default). Reasoning tokens
  // are billed as output, so lower effort = cheaper hunts.
  AI_REASONING_EFFORT: str(''),
  AI_FAST_REASONING_EFFORT: str(''),
  // Contributor-tier models (e.g. muse-spark-1.3-contributor) let the provider train on
  // the traffic. B0SS carries user data, so they are refused unless this is "true".
  AI_ALLOW_TRAINING_TIER: str('false'),
  AI_EMBEDDING_MODEL: str(''),
  AI_CONTEXT_TOKENS: int(64000),
  AI_MAX_OUTPUT_TOKENS: int(4096),
  AI_REQUEST_TIMEOUT_MS: int(120000),
  // After the provider's headers arrive, how long its reply body may go
  // silent before the call is aborted as stalled (a dripping body also
  // hits a total deadline derived from this). 0 = follow
  // AI_REQUEST_TIMEOUT_MS. Without this a stalled stream held the
  // worker/call forever: the request timer used to stop at headers.
  AI_STREAM_IDLE_TIMEOUT_MS: int(0),
  // Optional primary upstream: the AI relay on Bhavesh's laptop (holds the paid key).
  // When it answers its health check, AI calls go there; otherwise straight to AI_BASE_URL.
  AI_RELAY_URL: str(''), // e.g. https://api.hackwithai.xyz/ai/v1
  AI_RELAY_TOKEN: str(''), // same value as AI_RELAY_TOKEN in the laptop .env

  // --- Agent limits (cost and safety) ---
  AGENT_MAX_STEPS: int(40),
  AGENT_MAX_SUBAGENT_DEPTH: int(2),
  AGENT_MAX_CONCURRENT_JOBS_PER_USER: int(3),
  // Hunter-team specialists (1 GB VM sized): how many Specialist:*
  // sub-agents one hunt may have running at once.
  HUNT_SPECIALISTS_MAX: int(3),
  // Hard cap for one hunt turn (prompt + completion tokens across all steps).
  AGENT_TOKEN_BUDGET_PER_HUNT: int(400_000),
  // Non-stop hunts + supervisor (Cycle 9): a hunt keeps going in phases
  // until the strict completion predicate passes, a pause outcome
  // (paused-budget / paused-gate), scope exhaustion, or user stop. Each
  // phase is at most AGENT_MAX_STEPS steps / AGENT_TOKEN_BUDGET_PER_HUNT
  // tokens (a compaction point, not a stop). NONSTOP_MAX_PHASES is now
  // the supervisor epoch size (phases per epoch checkpoint) — it no
  // longer terminates the hunt.
  NONSTOP_MAX_PHASES: int(20),
  // Legacy keep-hunting nudge bound: retained for config compatibility.
  // Cycle 9 replaced it with supervisor stall events + recovery ladder;
  // no nudge count terminates a hunt or converts refusal into completed.
  KEEP_HUNTING_MAX_NUDGES: int(5),
  // In-scope assets in the coverage checklist (first N, in scope order).
  COVERAGE_MAX_ASSETS: int(10),
  // Noise governor tuning (Cycle 24): bounded in code (brakes
  // GOVERNOR_CONFIG_RANGES) — env values outside the safe ranges clamp,
  // they never disable the per-host brake. Defaults unchanged.
  GOVERNOR_CAPACITY: int(30),
  GOVERNOR_REFILL_PER_SEC: int(5),
  GOVERNOR_BASE_BACKOFF_MS: int(5000),
  GOVERNOR_MAX_BACKOFF_MS: int(300000),
  GOVERNOR_WAIT_BUDGET_MS: int(3000),

  // --- Spending control (tokens are prompt + completion as reported by the provider) ---
  // Free tokens every account gets per calendar month (UTC), used before the purchased
  // balance. 0 under the one-free-message rule (services/messageGate.js).
  FREE_MONTHLY_TOKENS: int(0),
  // Token cap for the single free message (all agent steps of that one reply).
  FREE_MESSAGE_TOKEN_BUDGET: int(30_000),
  // Agent steps (tool rounds) the free message may take before it must answer.
  FREE_MESSAGE_MAX_STEPS: int(6),
  // Also allow only one free message per signup IP (hashed). "false" turns that part off.
  FREE_MESSAGE_PER_IP: str('true'),
  // New email/password or Google accounts one IP may create per hour.
  SIGNUP_MAX_PER_IP_PER_HOUR: int(5),
  // Hard stop for the whole platform: estimated AI provider spend per calendar month, in USD. 0 = no cap.
  PLATFORM_MONTHLY_BUDGET_USD: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? 10 : Number(v)))
    .pipe(z.number().min(0)),
  // Optional JSON overrides: {"model-prefix":[inputUsdPer1M, outputUsdPer1M]}.
  AI_PRICE_TABLE: str(''),
  // Optional JSON list of token packs: [{"id":"starter","name":"Starter","tokens":250000,"price":9900}] (price in paise).
  TOKEN_PACKS: str(''),
  // Public site address (links in notifications and docs).
  FRONTEND_URL: str('https://hackwithai.xyz'),
  // Payments: there is NO payment gateway. Users pay the owner's UPI ID
  // directly (QR / UPI app link) and the owner approves each payment by hand in
  // Admin -> Payments. 'off' hides buying completely. Any other value (including
  // old 'razorpay' / 'stripe' values left in a host .env) means manual UPI.
  PAYMENT_PROVIDER: str('manual_upi'),
  // The UPI ID payments go to. Only this is ever shown to users (never bank details).
  UPI_ID: str('6376417976@ibl'),
  UPI_PAYEE_NAME: str('B0SS'),
  // Live exchange rates for the "≈ your currency" price hint ('' = built-in approximate table only).
  FX_RATES_URL: str('https://open.er-api.com/v6/latest/INR'),

  // --- Platform autopilot ---
  // How often submitted reports are checked for new triage activity (minutes). 0 = off.
  PLATFORM_POLL_MINUTES: int(15),
  // Feed: how often resolved HackerOne reports are re-checked for public disclosure.
  DISCLOSURE_POLL_HOURS: int(12),
  // Where Bugcrowd public disclosure pages live (overridden in tests only).
  BUGCROWD_PUBLIC_ORIGIN: str('https://bugcrowd.com'),

  // --- Optional email (triage-reply alerts) via Resend ---
  RESEND_API_KEY: str(''),
  EMAIL_FROM: str(''), // e.g. "B0SS <alerts@hackwithai.xyz>" (domain verified in Resend)
  RESEND_API_BASE: str('https://api.resend.com'),

  // --- Job worker ---
  // "inline" runs the worker inside the API process (handy for dev / single box).
  WORKER_MODE: z.enum(['inline', 'separate']).default('inline'),
  WORKER_CONCURRENCY: int(4),
  // Hunts (top-level agent turns) allowed to run at once across the WHOLE server.
  // Extra hunts wait in a first-come-first-served queue and start by themselves
  // when a slot frees up. Sub-agents of a running hunt are not limited by this.
  // 0 = no limit. Default 1: the 1 GB Oracle box runs one hunt at a time.
  MAX_CONCURRENT_HUNTS: int(1),
  JOB_LEASE_MS: int(60000),

  // --- Voice calls: idle auto-hangup (seconds of silence before the check-in, then before hanging up) ---
  CALL_IDLE_PROMPT_SEC: int(45),
  CALL_IDLE_HANGUP_SEC: int(15),

  // --- Scheduler (recurring hunts + agent reminders) ---
  SCHEDULER_POLL_MS: int(30000),
  SCHEDULE_MAX_ACTIVE_PER_USER: int(20),
  SCHEDULE_MIN_INTERVAL_MINUTES: int(5),
  REMINDER_MAX_PENDING_PER_USER: int(50),

  // --- Web tools ---
  WEB_SEARCH_PROVIDER: z.enum(['', 'searxng', 'brave']).default(''),
  WEB_SEARCH_URL: str(''),
  WEB_SEARCH_API_KEY: str(''),
  // Keyless search used when WEB_SEARCH_URL is empty (DuckDuckGo HTML endpoint by default).
  WEB_SEARCH_FALLBACK_URL: str(''),
  WEB_SEARCH_FALLBACK2_URL: str(''),
  HTTP_TOOL_TIMEOUT_MS: int(20000),
  HTTP_TOOL_MAX_BYTES: int(2 * 1024 * 1024),
  // Only for tests/dev: lets the HTTP tool reach 127.0.0.1 mock targets.
  ALLOW_PRIVATE_NETWORK_TARGETS: bool(false),

  // --- Sandboxed command execution (recon tooling) ---
  SANDBOX_DRIVER: z.enum(['', 'docker']).default(''),
  SANDBOX_IMAGE: str('b0ss/hunter-tools:latest'),
  SANDBOX_TIMEOUT_MS: int(10 * 60 * 1000),
  // Hard caps for one sandbox container (the host has 1 GB RAM + 3 GB swap).
  SANDBOX_MEMORY_MB: int(512),
  SANDBOX_CPUS: str('1'),
  SANDBOX_PIDS_LIMIT: int(128),
  // One heavy process at a time; extra runs queue behind it.
  SANDBOX_MAX_CONCURRENT: int(1),

  // --- Headless browser (Playwright) ---
  // Full path to a Chromium/Chrome binary, or empty to let Playwright find
  // its own. Empty + no Playwright installed = browser_open answers "not
  // installed" instead of failing.
  BROWSER_EXECUTABLE_PATH: str(''),
  PLAYWRIGHT_BROWSERS_PATH: str(''),

  // --- Bug bounty platform API bases (overridable so tests can use local mocks) ---
  HACKERONE_API_BASE: str('https://api.hackerone.com/v1'),
  BUGCROWD_API_BASE: str('https://hacker-api.bugcrowd.com/v1'),

  // --- Voice ---
  KOKORO_URL: str(''),
  PIPER_URL: str(''),
  STT_URL: str(''), // legacy self-hosted STT (POST <url>/transcribe)
  // OpenAI-compatible speech-to-text (Whisper large-v3 on Groq / Cloudflare
  // Workers AI / OpenAI ...). Off until STT_PROVIDER=openai + base URL + key.
  STT_PROVIDER: z.enum(['', 'openai']).default(''),
  STT_BASE_URL: str(''),
  STT_API_KEY: str(''),
  STT_MODEL: str('whisper-large-v3'),
  // Second model with its own free quota (Groq): used while the first one is rate-limited.
  STT_FALLBACK_MODEL: str(''),
  // OpenAI-compatible text-to-speech (POST <base>/audio/speech). Off by default;
  // calls then use the on-device / browser voice.
  TTS_PROVIDER: z.enum(['', 'openai']).default(''),
  TTS_BASE_URL: str(''),
  TTS_API_KEY: str(''),
  TTS_MODEL: str('tts-1'),
  TTS_VOICE: str('alloy'),

  // B0SS's default voice for everyone: Edge "Read aloud" Andrew Multilingual,
  // via the edge-tts sidecar (backend/edge-tts). Empty URL = off (client voices).
  EDGE_TTS_URL: str(''),
  EDGE_TTS_VOICE: str('en-US-AndrewMultilingualNeural'),
  EDGE_TTS_TIMEOUT_MS: int(4500),
  // Backup server voice when the default (Andrew) hard-fails on
  // Microsoft's side (live 2026-12-07: Andrew 502 / 12-15 s while Brian ~3 s).
  // Tried ONCE, sequentially, after Andrew fails; sticky per call (see
  // edgeVoice.js). Empty string turns the backup off.
  EDGE_TTS_FALLBACK_VOICE: str('en-US-BrianMultilingualNeural'),
  // DEPRECATED / IGNORED since callfix-v2: the old parallel hedge race
  // (Andrew vs Brian, whichever answered first) flipped the voice every
  // turn. edgeSpeechHedged now tries Andrew alone with the full timeout
  // and only then Brian once. Kept so old env files still parse.
  EDGE_TTS_HEDGE_MS: int(4000),
  // Call TTS provider plug-in (ttsProvider.js). Default '' = Edge (the
  // current fixed Andrew voice). 'azure' / 'google' only take effect
  // when explicitly set AND their key below is present — adding a key
  // alone never switches the voice. Azure Speech F0 (free tier) and
  // Google Cloud TTS (free tier) are the recommended replacements for
  // the unofficial Edge endpoint; both need Bhavesh's own account/key.
  CALL_TTS_PROVIDER: z.enum(['', 'edge', 'azure', 'google']).default(''),
  AZURE_SPEECH_KEY: str(''),
  AZURE_SPEECH_REGION: str(''),
  AZURE_SPEECH_VOICE: str('en-US-AndrewMultilingualNeural'),
  GOOGLE_TTS_API_KEY: str(''),
  GOOGLE_TTS_VOICE: str('en-IN-Neural2-B'),

  // --- Avatar image generation (Cycle 22, optional, off by default) ---
  // B0SS's chat AI (Meta Muse Spark) cannot draw images. Only when an
  // OpenAI-compatible images provider is configured here (key stays
  // server-side, never pasted in chat) can "Change avatar to <words>"
  // generate options; otherwise that path honestly says so and the
  // upload path is used. IMAGE_GEN_TOKEN_COST is what ONE generated
  // option costs the user in tokens; 0 keeps generation off even when
  // a provider is set, so it can never be silently free.
  IMAGE_GEN_PROVIDER: z.enum(['', 'openai-compatible']).default(''),
  IMAGE_GEN_BASE_URL: str(''),
  IMAGE_GEN_API_KEY: str(''),
  IMAGE_GEN_MODEL: str(''),
  IMAGE_GEN_TOKEN_COST: int(0),
  IMAGE_GEN_TIMEOUT_MS: int(90000),

  // --- B0SS calls the user (incoming-call screen) ---
  // Seconds an incoming call rings before it counts as missed.
  RING_TIMEOUT_SEC: int(30),
  // Web Push (ring with the tab closed, where the browser supports it). Off
  // until both VAPID keys are set (generate once: npx web-push generate-vapid-keys).
  VAPID_PUBLIC_KEY: str(''),
  VAPID_PRIVATE_KEY: str(''),
  VAPID_SUBJECT: str('mailto:support@hackwithai.xyz'),

  // --- Payments (manual UPI, see PAYMENT_PROVIDER above) ---
  WALLET_CURRENCY: str('INR'),

  // --- OAuth connectors (each becomes "available" once its client id/secret are set) ---
  GITHUB_CLIENT_ID: str(''),
  GITHUB_CLIENT_SECRET: str(''),
  GOOGLE_CLIENT_ID: str(''),
  GOOGLE_CLIENT_SECRET: str(''),
  // Google's public signing keys for ID tokens ("Sign in with Google"). Tests point this at a mock.
  GOOGLE_JWKS_URL: str('https://www.googleapis.com/oauth2/v3/certs'),

  // --- Guest accounts ---
  // New guest accounts one IP address may create per 24h (returning devices don't count).
  GUEST_MAX_NEW_PER_IP_PER_DAY: int(10),
  // Free messages every non-admin account gets in its lifetime in PRODUCTION mode.
  // After that a recharged balance is needed. The Admin panel can override it
  // (services/platformState.js). See services/messageGate.js.
  GUEST_MESSAGE_LIMIT: int(5),
  // Test / Production switch in the Admin panel (services/platformState.js).
  // This is only the starting value until an admin flips it; the choice is saved in Mongo.
  PLATFORM_MODE_DEFAULT: z.enum(['test', 'production']).default('test'),
  // Admin activity log: entries older than this are deleted automatically (Mongo TTL).
  ACTIVITY_RETENTION_DAYS: int(365),
  SLACK_CLIENT_ID: str(''),
  SLACK_CLIENT_SECRET: str(''),
  NOTION_CLIENT_ID: str(''),
  NOTION_CLIENT_SECRET: str(''),
});

function load() {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  const env = parsed.data;

  // Secrets must be real in production. In dev/test we generate throwaway ones so
  // the server can start without any setup (they change on every restart).
  if (env.NODE_ENV === 'production') {
    const missing = ['MONGODB_URI', 'JWT_SECRET', 'ENCRYPTION_KEY', 'URL_SIGNING_SECRET'].filter((k) => !env[k]);
    if (missing.length) throw new Error(`Missing required production settings: ${missing.join(', ')}`);
    if (env.JWT_SECRET.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
    if (env.ALLOW_PRIVATE_NETWORK_TARGETS) throw new Error('ALLOW_PRIVATE_NETWORK_TARGETS must be off in production');
  }

  return {
    ...env,
    isProd: env.NODE_ENV === 'production',
    isTest: env.NODE_ENV === 'test',
    adminEmails: env.ADMIN_EMAILS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    corsOrigins: env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
    aiConfigured: Boolean(env.AI_MODEL && ((env.AI_BASE_URL && env.AI_API_KEY) || (env.AI_RELAY_URL && env.AI_RELAY_TOKEN))),
    aiDirectConfigured: Boolean(env.AI_BASE_URL && env.AI_API_KEY && env.AI_MODEL),
    aiRelayConfigured: Boolean(env.AI_RELAY_URL && env.AI_RELAY_TOKEN),
    googleSignInConfigured: Boolean(env.GOOGLE_CLIENT_ID),
  };
}

export const config = load();

/** Re-read process.env. Only used by tests that tweak variables between suites. */
export function reloadConfig() {
  Object.assign(config, load());
  return config;
}
