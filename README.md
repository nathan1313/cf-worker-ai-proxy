# cf-worker-ai-proxy

A hardened, standalone Cloudflare Worker LLM gateway designed to keep upstream AI provider keys off client devices and behind strict authentication, rate limits, payload ceilings, PII redaction, and automatic multi-vendor failover.

## Why This Exists

Calling LLM APIs directly from mobile or browser clients leaks keys and invites unbounded token spend. Putting a lightweight Cloudflare Worker in front of your LLM vendors gives you a single, auditable enforcement boundary:

- **Fail-closed shared secret gate** (`X-Internal-Secret` verified in constant time) so only your backend / BFF / edge layer can reach the Worker.
- **Zero-trust JWT verification** against any remote OIDC / JWKS endpoint (Supabase Auth, Auth0, Clerk, Cognito) using `jose` with cached key sets.
- **Per-user Durable Object rate limiting** enforcing both per-minute and per-day fixed windows with accurate `Retry-After` headers — backed by SQLite Durable Objects (works on Cloudflare's Free and Paid plans).
- **Streaming byte-capped payload guards** (`64 KB` for text routes, `6 MB` for vision extraction) that abort oversized chunked streams even when `Content-Length` is omitted or spoofed.
- **Fail-closed PII redactor** combining top-level field allow-lists, recursive PII key stripping, and inline regex redaction (emails, phone numbers, SSNs) with an `X-Pii-Strip` audit header.
- **Server-owned task prompts** (`summarize`, `classify`, `extract-structured`, `extract-image`) so callers pick a task instead of supplying arbitrary system prompts.
- **Multi-vendor LLM failover**: primary OpenRouter routing (up to 3 fallback models per request) with automatic failover to any secondary OpenAI-compatible provider (OpenAI, Groq, Together, Fireworks, etc.).

## Architecture

```
Client / BFF
   │
   ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                         cf-worker-ai-proxy (Edge)                          │
│                                                                            │
│  [1] X-Internal-Secret   Constant-time compare (fails closed if unset)     │
│           │                                                                │
│  [2] JWKS JWT Auth       RS256/ES256 verification via cached remote JWKS   │
│           │                                                                │
│  [3] Rate Limiter (DO)   One SQLite Durable Object per `user.sub`          │
│           │              (per-minute + per-day fixed windows -> 429)       │
│  [4] Payload Guard       Streaming byte cap + per-task schema validation   │
│           │                                                                │
│  [5] PII Redactor        Allow-list + recursive key strip + inline scrub   │
│           │                                                                │
│  [6] Multi-Vendor LLM    OpenRouter (multi-model) ──failover──▶ Fallback   │
│      Failover                                                  Provider    │
└────────────────────────────────────────────────────────────────────────────┘
   │
   ▼
Standardized OpenAI-compatible JSON envelope (`choices`, `usage`, `model_used`)
```

## API Endpoints

All routes except `GET /ai/healthz` and `OPTIONS *` require:
- `X-Internal-Secret: <INTERNAL_SECRET>`
- `Authorization: Bearer <USER_JWT>`
- `Content-Type: application/json`

| Method | Path | Body Cap | PII Strip | Purpose |
|---|---|---|---|---|
| `GET` | `/ai/healthz` | — | — | Open health probe (`{ ok: true, ts }`) |
| `POST` | `/ai/summarize` | 64 KB | Yes | Summarize `text` or `messages[]` into `{ summary, key_points }` |
| `POST` | `/ai/classify` | 64 KB | Yes | Classify `text` into candidate `labels[]` (`{ category, confidence, reason }`) |
| `POST` | `/ai/extract-structured` | 64 KB | Yes | Extract requested `fields[]` from `text` (`{ data, missing_fields }`) |
| `POST` | `/ai/extract-image` | 6 MB | — | Multimodal structured extraction from a base64 JPEG/PNG `image_data_url` |

### Example Request (`POST /ai/classify`)

```bash
curl -X POST https://your-worker.workers.dev/ai/classify \
  -H "Content-Type: application/json" \
  -H "X-Internal-Secret: $INTERNAL_SECRET" \
  -H "Authorization: Bearer $USER_JWT" \
  -d '{
    "text": "I was charged twice for my monthly subscription.",
    "labels": ["billing", "technical", "account", "other"]
  }'
```

### Example Response

```json
{
  "choices": [
    {
      "message": {
        "role": "assistant",
        "content": "{\"category\":\"billing\",\"confidence\":0.98,\"reason\":\"The user reports a duplicate subscription charge.\"}"
      }
    }
  ],
  "usage": {
    "prompt_tokens": 112,
    "completion_tokens": 31
  },
  "model_used": {
    "vendor": "openrouter",
    "model": "google/gemma-3-27b-it:free",
    "attempts": 1
  }
}
```

Text routes also emit `X-Pii-Strip` listing any stripped keys or inline patterns redacted before the upstream LLM call.

## Configuration

| Variable / Secret | Type | Required | Default | Description |
|---|---|---|---|---|
| `OPENROUTER_API_KEY` | Secret | Yes* | — | Primary OpenRouter API key (recommended: attach a spend cap) |
| `JWKS_URL` | Secret / Var | Yes | — | OIDC / Auth JWKS URL (e.g. `https://your-project.supabase.co/auth/v1/.well-known/jwks.json`) |
| `INTERNAL_SECRET` | Secret | Yes | — | Shared secret verified against `X-Internal-Secret` (Worker fails closed if unset) |
| `FALLBACK_API_KEY` | Secret | No* | — | Secondary OpenAI-compatible vendor API key for automatic failover |
| `FALLBACK_BASE_URL` | Var | No | `https://api.openai.com/v1/chat/completions` | Secondary vendor chat completions endpoint |
| `FALLBACK_TEXT_MODEL` | Var | No | `gpt-4o-mini` | Secondary vendor model for text routes |
| `FALLBACK_VISION_MODEL` | Var | No | `gpt-4o-mini` | Secondary vendor model for `/ai/extract-image` |
| `JWT_ISSUER` | Var | No | Auto-inferred for `/auth/v1` | Expected JWT `iss` claim |
| `JWT_AUDIENCE` | Var | No | — | Expected JWT `aud` claim (e.g. `authenticated`) |
| `TEXT_MODELS` | Var | No | `google/gemma-3-27b-it:free,meta-llama/llama-3.3-70b-instruct:free` | Comma-separated OpenRouter text models (max 3) |
| `VISION_MODELS` | Var | No | `google/gemma-3-27b-it:free,qwen/qwen2.5-vl-72b-instruct:free` | Comma-separated OpenRouter vision models (max 3) |
| `RATE_LIMIT_PER_MIN` | Var | No | `10` | Per-user requests allowed per 60-second window |
| `RATE_LIMIT_PER_DAY` | Var | No | `100` | Per-user requests allowed per 24-hour window |
| `APP_REFERER` | Var | No | — | Optional `HTTP-Referer` sent to OpenRouter |
| `APP_TITLE` | Var | No | `cf-worker-ai-proxy` | Optional `X-Title` sent to OpenRouter |
| `RATE_LIMITER` | DO Binding | Yes | `UserRateLimiter` | Durable Object binding configured in `wrangler.toml` |

\*At least one of `OPENROUTER_API_KEY` or `FALLBACK_API_KEY` must be configured.

## Local Development & Verification

```bash
# 1. Install dependencies
npm install

# 2. Run strict TypeScript typecheck
npm run typecheck

# 3. Run the unit test suite (JWT, PII, rate limiter, payload caps, failover, handler)
npm test

# 4. Run locally with Wrangler
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your local test keys
npm run dev
```

## Deploying to Cloudflare Workers

```bash
# Configure secrets (never commit these to wrangler.toml)
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put JWKS_URL
npx wrangler secret put INTERNAL_SECRET

# Optional: configure a secondary failover provider
npx wrangler secret put FALLBACK_API_KEY

# Deploy to production (or `--env dev` for the staging worker)
npm run deploy
```

## Project Layout

```
cf-worker-ai-proxy/
├── src/
│   ├── index.ts          # Cloudflare Worker entrypoint & Durable Object export
│   ├── handler.ts        # Dependency-injected HTTP router & security pipeline
│   ├── jwt.ts            # Remote JWKS verification with in-memory key cache
│   ├── pii.ts            # Allow-list + recursive PII key stripper + inline redactor
│   ├── limits.ts         # Streaming byte cap, per-task validators, constant-time compare
│   ├── prompts.ts        # Server-owned task system prompts & user prompt builders
│   ├── rateLimitCore.ts  # Runtime-agnostic fixed-window rate limiter algorithm
│   ├── rateLimit.ts      # Cloudflare Durable Object wrapper (`UserRateLimiter`)
│   └── vendors.ts        # OpenRouter + OpenAI-compatible multi-vendor failover client
├── test/
│   ├── handler.test.ts   # End-to-end route, auth, rate-limit, and payload guard tests
│   ├── jwt.test.ts       # Real RS256 JWKS signing & claim verification tests
│   ├── pii.test.ts       # Allow-list, nested key stripping, and inline redaction tests
│   ├── rateLimit.test.ts # Fixed-window minute/day exhaustion, rollover, and isolation tests
│   └── vendors.test.ts   # Model parsing and multi-vendor failover tests
├── wrangler.toml         # Worker + SQLite Durable Object configuration
├── tsconfig.json         # Strict TypeScript configuration
├── .dev.vars.example     # Local Wrangler secrets template
└── LICENSE               # MIT License
```

## License

MIT — Copyright (c) 2026 Nathan Roth.
