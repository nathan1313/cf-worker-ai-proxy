import { describe, expect, it } from 'vitest';
import { createHandler, type Env } from '../src/handler.ts';
import {
  LimitError,
  MAX_TEXT_BODY_BYTES,
  readJsonLimited,
  safeEqual,
  validateClassify,
  validateExtractImage,
  validateExtractStructured,
  validateSummarize,
} from '../src/limits.ts';
import type { ChatInput } from '../src/vendors.ts';

const USER = { sub: 'user-123', email: null, role: 'authenticated', iat: 1_700_000_000 };

function setup(opts: { allow?: boolean; jwtOk?: boolean; vendorError?: string } = {}) {
  const chatCalls: ChatInput[] = [];
  const handle = createHandler({
    verifyJwt: () =>
      opts.jwtOk === false
        ? Promise.reject(new Error('invalid_token'))
        : Promise.resolve(USER),
    chat: (input) => {
      chatCalls.push(input);
      if (opts.vendorError) {
        return Promise.reject(new Error(opts.vendorError));
      }
      return Promise.resolve({
        content: '{"summary":"ok","key_points":["a"]}',
        model: 'test-model',
        vendor: 'openrouter',
        inputTokens: 12,
        outputTokens: 34,
        attempts: 1,
      });
    },
  });

  const env: Env = {
    OPENROUTER_API_KEY: 'test-key',
    JWKS_URL: 'https://your-project.supabase.co/auth/v1/.well-known/jwks.json',
    INTERNAL_SECRET: 'test-internal-secret',
    RATE_LIMITER: {
      idFromName: (name) => name,
      get: () => ({
        check: () =>
          Promise.resolve({
            allowed: opts.allow !== false,
            retryAfterS: 14,
            reason: 'rate_per_min' as const,
          }),
      }),
    },
  };

  return { handle, env, chatCalls };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://api.example.test${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer sample-jwt',
      'x-internal-secret': 'test-internal-secret',
      ...headers,
    },
    body: JSON.stringify(body),
  });

describe('createHandler routes & envelopes', () => {
  it('exposes /ai/healthz without auth and handles CORS preflight', async () => {
    const { handle, env } = setup({ jwtOk: false });
    const health = await handle(new Request('https://api.example.test/ai/healthz'), env);
    expect(health.status).toBe(200);
    const body = (await health.json()) as { ok: boolean; ts: number };
    expect(body.ok).toBe(true);
    expect(typeof body.ts).toBe('number');

    const preflight = await handle(
      new Request('https://api.example.test/ai/summarize', { method: 'OPTIONS' }),
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('POST');
  });

  it('routes /ai/summarize, strips PII, and returns the standardized envelope', async () => {
    const { handle, env, chatCalls } = setup();
    const res = await handle(
      post('/ai/summarize', {
        messages: [
          { role: 'customer', content: 'Reach me at alice@example.com about ticket 42.', customer_name: 'Alice' },
        ],
        email: 'alice@example.com',
        max_bullets: 3,
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Pii-Strip')).toContain('email');
    expect(res.headers.get('X-Pii-Strip')).toContain('messages[0].customer_name');
    expect(res.headers.get('X-Pii-Strip')).toContain('messages[0].content:email');

    const json = (await res.json()) as {
      choices: Array<{ message: { role: string; content: string } }>;
      usage: { prompt_tokens: number; completion_tokens: number };
      model_used: { vendor: string; model: string; attempts: number };
    };
    expect(json.choices[0]?.message.role).toBe('assistant');
    expect(json.usage).toEqual({ prompt_tokens: 12, completion_tokens: 34 });
    expect(json.model_used).toEqual({ vendor: 'openrouter', model: 'test-model', attempts: 1 });

    const prompt = String(chatCalls[0]?.user ?? '');
    expect(prompt).not.toContain('alice@example.com');
    expect(prompt).toContain('[REDACTED_EMAIL]');
  });

  it('routes /ai/classify with candidate labels', async () => {
    const { handle, env, chatCalls } = setup();
    const res = await handle(
      post('/ai/classify', {
        text: 'The invoice total was charged twice this morning.',
        labels: ['billing', 'technical', 'sales'],
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(chatCalls).toHaveLength(1);
    expect(chatCalls[0]?.temperature).toBe(0);
    expect(String(chatCalls[0]?.user)).toContain('billing, technical, sales');
  });

  it('routes /ai/extract-structured with explicit target fields', async () => {
    const { handle, env, chatCalls } = setup();
    const res = await handle(
      post('/ai/extract-structured', {
        text: 'Order #9041 shipped on 2026-03-14 via Ground.',
        fields: ['order_id', 'ship_date', 'carrier'],
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(chatCalls).toHaveLength(1);
    expect(String(chatCalls[0]?.user)).toContain('order_id, ship_date, carrier');
  });

  it('routes /ai/extract-image using vision mode and validates image data URLs', async () => {
    const { handle, env, chatCalls } = setup();
    const res = await handle(
      post('/ai/extract-image', {
        image_data_url: 'data:image/jpeg;base64,AAAA',
        fields: ['vendor', 'total'],
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(chatCalls).toHaveLength(1);
    expect(chatCalls[0]?.mode).toBe('vision');
    expect(chatCalls[0]?.maxOutputTokens).toBeGreaterThanOrEqual(1500);

    const bad = await handle(
      post('/ai/extract-image', { image_data_url: 'https://remote.invalid/doc.jpg' }),
      env,
    );
    expect(bad.status).toBe(400);
    expect(chatCalls).toHaveLength(1);
  });
});

describe('authentication, internal secret, and rate limiting', () => {
  it('fails closed when INTERNAL_SECRET is missing, unconfigured, or wrong', async () => {
    const { handle, env, chatCalls } = setup();
    env.INTERNAL_SECRET = 'shared-secret';
    const payload = { text: 'hello world' };

    expect((await handle(post('/ai/classify', payload, { 'x-internal-secret': '' }), env)).status).toBe(401);
    expect((await handle(post('/ai/classify', payload, { 'x-internal-secret': 'wrong' }), env)).status).toBe(401);
    expect((await handle(post('/ai/classify', payload, { 'x-internal-secret': 'shared-secret' }), env)).status).toBe(200);

    env.INTERNAL_SECRET = undefined;
    expect((await handle(post('/ai/classify', payload, { 'x-internal-secret': 'shared-secret' }), env)).status).toBe(401);
    expect(chatCalls).toHaveLength(1);
  });

  it('returns 401 when JWT verification fails across all protected routes', async () => {
    const { handle, env, chatCalls } = setup({ jwtOk: false });
    for (const route of ['/ai/summarize', '/ai/classify', '/ai/extract-structured', '/ai/extract-image']) {
      const res = await handle(post(route, {}), env);
      expect(res.status).toBe(401);
    }
    expect(chatCalls).toHaveLength(0);
  });

  it('returns 429 with Retry-After when rate limited and never calls vendors', async () => {
    const { handle, env, chatCalls } = setup({ allow: false });
    const res = await handle(post('/ai/classify', { text: 'test' }), env);
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('14');
    const body = (await res.json()) as { error: string; retry_after_s: number };
    expect(body.error).toBe('rate_limited');
    expect(body.retry_after_s).toBe(14);
    expect(chatCalls).toHaveLength(0);
  });

  it('returns 404 for unknown routes or non-POST methods after auth', async () => {
    const { handle, env } = setup();
    expect((await handle(post('/ai/does-not-exist', {}), env)).status).toBe(404);
    const getReq = new Request('https://api.example.test/ai/classify', {
      method: 'GET',
      headers: { authorization: 'Bearer t', 'x-internal-secret': 'test-internal-secret' },
    });
    expect((await handle(getReq, env)).status).toBe(404);
  });

  it('surfaces upstream vendor failures as 502 vendor_failed', async () => {
    const { handle, env } = setup({ vendorError: 'all_vendors_failed (openrouter: 503)' });
    const res = await handle(post('/ai/classify', { text: 'test' }), env);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('vendor_failed');
    expect(body.message).toContain('all_vendors_failed');
  });
});

describe('payload guards, streaming byte caps, and validators', () => {
  it('rejects oversized and malformed payloads before calling vendors', async () => {
    const { handle, env, chatCalls } = setup();

    expect((await handle(post('/ai/summarize', {}), env)).status).toBe(400);
    expect(
      (await handle(post('/ai/summarize', { messages: [{ role: 'user', content: 'x'.repeat(4500) }] }), env)).status,
    ).toBe(413);
    expect((await handle(post('/ai/classify', { text: '' }), env)).status).toBe(400);
    expect((await handle(post('/ai/classify', { text: 'ok', labels: ['only-one'] }), env)).status).toBe(400);
    expect((await handle(post('/ai/extract-structured', { text: '' }), env)).status).toBe(400);
    expect((await handle(post('/ai/extract-image', { image_data_url: 'data:application/pdf;base64,AA' }), env)).status).toBe(400);

    const oversizedImage = 'data:image/png;base64,' + 'A'.repeat(5_900_000);
    expect((await handle(post('/ai/extract-image', { image_data_url: oversizedImage }), env)).status).toBe(413);
    expect(chatCalls).toHaveLength(0);
  });

  it('enforces streaming byte cap even when Content-Length is omitted', async () => {
    const chunks = [
      new TextEncoder().encode('{"text":"'),
      new Uint8Array(MAX_TEXT_BODY_BYTES + 128).fill(65),
      new TextEncoder().encode('"}'),
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const req = new Request('https://api.example.test/ai/classify', {
      method: 'POST',
      body: stream,
      // @ts-expect-error duplex is required by Node fetch for ReadableStream bodies
      duplex: 'half',
    });

    await expect(readJsonLimited(req, MAX_TEXT_BODY_BYTES)).rejects.toThrow(LimitError);
  });

  it('validates individual helper functions and constant-time safeEqual', () => {
    expect(() => validateSummarize({ text: 'A short paragraph.' })).not.toThrow();
    expect(() => validateClassify({ text: 'Billing question', labels: ['billing', 'other'] })).not.toThrow();
    expect(() => validateExtractStructured({ text: 'Total: $42', fields: ['total'] })).not.toThrow();
    expect(
      validateExtractImage({ image_data_url: 'data:image/png;base64,AAAA' }).imageDataUrl.startsWith('data:image/png'),
    ).toBe(true);

    expect(() => validateClassify({ text: 'x'.repeat(10_001) })).toThrow(LimitError);
    expect(safeEqual('secret-value', 'secret-value')).toBe(true);
    expect(safeEqual('secret-value', 'secret-valuX')).toBe(false);
    expect(safeEqual('short', 'longer-string')).toBe(false);
  });
});
