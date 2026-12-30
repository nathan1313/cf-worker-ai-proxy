// Request handling with injected JWT verification and LLM vendor dispatch so every security
// control can be unit-tested without Cloudflare Workers or live upstream API calls.

import type { VerifiedUser, VerifyJwtFn } from './jwt.ts';
import {
  LimitError,
  MAX_TEXT_BODY_BYTES,
  MAX_VISION_BODY_BYTES,
  readJsonLimited,
  safeEqual,
  validateClassify,
  validateExtractImage,
  validateExtractStructured,
  validateSummarize,
} from './limits.ts';
import { stripPii, type PiiReport } from './pii.ts';
import {
  CLASSIFY_SYSTEM_PROMPT,
  EXTRACT_IMAGE_SYSTEM_PROMPT,
  EXTRACT_STRUCTURED_SYSTEM_PROMPT,
  SUMMARIZE_SYSTEM_PROMPT,
  buildClassifyUserPrompt,
  buildExtractImageUserPrompt,
  buildExtractStructuredUserPrompt,
  buildSummarizeUserPrompt,
} from './prompts.ts';
import type { RateLimitDecision } from './rateLimitCore.ts';
import {
  DEFAULT_TEXT_MODELS,
  DEFAULT_VISION_MODELS,
  parseModels,
  type ChatFn,
  type ProviderEnv,
  type VendorResult,
} from './vendors.ts';

export interface RateLimiterStub {
  check(userId: string, perMin: number, perDay: number): Promise<RateLimitDecision>;
}

export interface RateLimiterNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): RateLimiterStub;
}

export interface Env extends ProviderEnv {
  JWKS_URL: string;
  JWT_ISSUER?: string;
  JWT_AUDIENCE?: string;
  INTERNAL_SECRET?: string;
  TEXT_MODELS?: string;
  VISION_MODELS?: string;
  RATE_LIMIT_PER_MIN?: string;
  RATE_LIMIT_PER_DAY?: string;
  RATE_LIMITER: RateLimiterNamespace;
}

export interface Deps {
  verifyJwt: VerifyJwtFn;
  chat: ChatFn;
}

const cors: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Internal-Secret',
  'Access-Control-Max-Age': '86400',
};

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...cors, ...(init.headers ?? {}) },
  });
}

const errorResponse = (status: number, code: string, message?: string) =>
  json({ error: code, message }, { status });

function envelope(result: VendorResult, extraHeaders?: HeadersInit): Response {
  return json(
    {
      choices: [{ message: { role: 'assistant', content: result.content } }],
      usage: { prompt_tokens: result.inputTokens, completion_tokens: result.outputTokens },
      model_used: {
        vendor: result.vendor,
        model: result.model,
        attempts: result.attempts ?? 1,
      },
    },
    extraHeaders ? { headers: extraHeaders } : {},
  );
}

function piiAuditHeaders(report: PiiReport): Record<string, string> {
  const entries = [...report.stripped_fields, ...report.redacted_patterns];
  return { 'X-Pii-Strip': entries.join(',') };
}

export function createHandler(deps: Deps) {
  return async function handle(req: Request, env: Env): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (path === '/ai/healthz') return json({ ok: true, ts: Date.now() });

    // Fail closed if INTERNAL_SECRET is unconfigured or does not match X-Internal-Secret.
    if (!env.INTERNAL_SECRET || !safeEqual(req.headers.get('X-Internal-Secret') ?? '', env.INTERNAL_SECRET)) {
      return errorResponse(401, 'unauthenticated', 'missing_internal_secret');
    }

    let user: VerifiedUser;
    try {
      user = await deps.verifyJwt(req, {
        jwksUrl: env.JWKS_URL,
        issuer: env.JWT_ISSUER,
        audience: env.JWT_AUDIENCE,
      });
    } catch (err) {
      return errorResponse(401, 'unauthenticated', (err as Error).message);
    }

    const perMin = Number(env.RATE_LIMIT_PER_MIN ?? '10');
    const perDay = Number(env.RATE_LIMIT_PER_DAY ?? '100');
    const limiterStub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(user.sub));
    const limit = await limiterStub.check(user.sub, perMin, perDay);
    if (!limit.allowed) {
      return json(
        { error: 'rate_limited', reason: limit.reason, retry_after_s: limit.retryAfterS },
        { status: 429, headers: { 'Retry-After': String(limit.retryAfterS) } },
      );
    }

    if (req.method !== 'POST') {
      return errorResponse(404, 'not_found', `No route for ${req.method} ${path}`);
    }

    try {
      if (path === '/ai/summarize') return await handleSummarize(req, env, deps);
      if (path === '/ai/classify') return await handleClassify(req, env, deps);
      if (path === '/ai/extract-structured') return await handleExtractStructured(req, env, deps);
      if (path === '/ai/extract-image') return await handleExtractImage(req, env, deps);
    } catch (err) {
      if (err instanceof LimitError) {
        return errorResponse(
          err.status,
          err.status === 413 ? 'payload_too_large' : 'bad_request',
          err.message,
        );
      }
      console.error(`[proxy] ${path} failed for ${user.sub}:`, err);
      return errorResponse(502, 'vendor_failed', String((err as Error).message ?? err));
    }

    return errorResponse(404, 'not_found', `No route for ${req.method} ${path}`);
  };
}

async function handleSummarize(req: Request, env: Env, deps: Deps): Promise<Response> {
  const body = await readJsonLimited(req, MAX_TEXT_BODY_BYTES);
  validateSummarize(body);
  const { sanitized, report } = stripPii(body);
  const result = await deps.chat(
    {
      mode: 'text',
      models: parseModels(env.TEXT_MODELS, DEFAULT_TEXT_MODELS),
      system: SUMMARIZE_SYSTEM_PROMPT,
      user: buildSummarizeUserPrompt(sanitized),
      temperature: 0.3,
      maxOutputTokens: 500,
    },
    env,
  );
  return envelope(result, piiAuditHeaders(report));
}

async function handleClassify(req: Request, env: Env, deps: Deps): Promise<Response> {
  const body = await readJsonLimited(req, MAX_TEXT_BODY_BYTES);
  validateClassify(body);
  const { sanitized, report } = stripPii(body);
  const result = await deps.chat(
    {
      mode: 'text',
      models: parseModels(env.TEXT_MODELS, DEFAULT_TEXT_MODELS),
      system: CLASSIFY_SYSTEM_PROMPT,
      user: buildClassifyUserPrompt(sanitized),
      temperature: 0,
      maxOutputTokens: 300,
    },
    env,
  );
  return envelope(result, piiAuditHeaders(report));
}

async function handleExtractStructured(req: Request, env: Env, deps: Deps): Promise<Response> {
  const body = await readJsonLimited(req, MAX_TEXT_BODY_BYTES);
  validateExtractStructured(body);
  const { sanitized, report } = stripPii(body);
  const result = await deps.chat(
    {
      mode: 'text',
      models: parseModels(env.TEXT_MODELS, DEFAULT_TEXT_MODELS),
      system: EXTRACT_STRUCTURED_SYSTEM_PROMPT,
      user: buildExtractStructuredUserPrompt(sanitized),
      temperature: 0,
      maxOutputTokens: 800,
    },
    env,
  );
  return envelope(result, piiAuditHeaders(report));
}

async function handleExtractImage(req: Request, env: Env, deps: Deps): Promise<Response> {
  const body = await readJsonLimited(req, MAX_VISION_BODY_BYTES);
  const { imageDataUrl, fields, instructions } = validateExtractImage(body);
  const result = await deps.chat(
    {
      mode: 'vision',
      models: parseModels(env.VISION_MODELS, DEFAULT_VISION_MODELS),
      system: EXTRACT_IMAGE_SYSTEM_PROMPT,
      user: [
        { type: 'text', text: buildExtractImageUserPrompt(fields, instructions) },
        { type: 'image_url', image_url: { url: imageDataUrl, detail: 'high' } },
      ],
      temperature: 0,
      maxOutputTokens: 1500,
    },
    env,
  );
  return envelope(result);
}
