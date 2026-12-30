// Per-user fixed-window rate limiter backed by one Cloudflare Durable Object instance per user.
import { DurableObject } from 'cloudflare:workers';
import {
  FixedWindowLimiter,
  type RateLimitDecision,
  type RateLimitRecord,
} from './rateLimitCore.ts';

export type { RateLimitDecision, RateLimitRecord, RateLimitStorage } from './rateLimitCore.ts';
export { FixedWindowLimiter } from './rateLimitCore.ts';

export class UserRateLimiter extends DurableObject<unknown> {
  private readonly limiter: FixedWindowLimiter;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.limiter = new FixedWindowLimiter({
      get: <T>(key: string) => ctx.storage.get<T>(key),
      put: (key: string, value: unknown) => ctx.storage.put(key, value),
    });
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/check') {
      const b = (await req.json()) as { user_id: string; per_min: number; per_day: number };
      return Response.json(await this.check(b.user_id, b.per_min, b.per_day));
    }
    if (url.pathname === '/state') {
      const b = (await req.json()) as { user_id: string };
      return Response.json(await this.state(b.user_id));
    }
    return new Response('not_found', { status: 404 });
  }

  check(userId: string, perMin: number, perDay: number): Promise<RateLimitDecision> {
    return this.limiter.check(userId, perMin, perDay);
  }

  state(userId: string): Promise<RateLimitRecord> {
    return this.limiter.state(userId);
  }
}
