// Pure fixed-window per-user rate limiter core, decoupled from Cloudflare's Durable Object runtime
// so the exact algorithm can be unit-tested deterministically.

export interface RateLimitRecord {
  user_id: string;
  minute_count: number;
  day_count: number;
  minute_window_start: number;
  day_window_start: number;
  per_min_limit: number;
  per_day_limit: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterS: number;
  reason?: 'rate_per_min' | 'rate_per_day';
}

export interface RateLimitStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export class FixedWindowLimiter {
  private readonly storage: RateLimitStorage;
  private readonly now: () => number;

  constructor(storage: RateLimitStorage, now: () => number = () => Date.now()) {
    this.storage = storage;
    this.now = now;
  }

  rateKey(userId: string): string {
    return `rate:${userId}`;
  }

  async check(userId: string, perMin: number, perDay: number): Promise<RateLimitDecision> {
    const now = this.now();
    const key = this.rateKey(userId);
    const cur: RateLimitRecord = (await this.storage.get<RateLimitRecord>(key)) ?? {
      user_id: userId,
      minute_count: 0,
      day_count: 0,
      minute_window_start: now,
      day_window_start: now,
      per_min_limit: perMin,
      per_day_limit: perDay,
    };

    if (now - cur.minute_window_start >= MINUTE_MS) {
      cur.minute_count = 0;
      cur.minute_window_start = now;
    }
    if (now - cur.day_window_start >= DAY_MS) {
      cur.day_count = 0;
      cur.day_window_start = now;
    }

    if (cur.minute_count >= perMin) {
      return {
        allowed: false,
        retryAfterS: Math.max(1, Math.ceil((cur.minute_window_start + MINUTE_MS - now) / 1000)),
        reason: 'rate_per_min',
      };
    }
    if (cur.day_count >= perDay) {
      return {
        allowed: false,
        retryAfterS: Math.max(1, Math.ceil((cur.day_window_start + DAY_MS - now) / 1000)),
        reason: 'rate_per_day',
      };
    }

    cur.minute_count += 1;
    cur.day_count += 1;
    cur.per_min_limit = perMin;
    cur.per_day_limit = perDay;
    await this.storage.put(key, cur);
    return { allowed: true, retryAfterS: 0 };
  }

  async state(userId: string): Promise<RateLimitRecord> {
    return (
      (await this.storage.get<RateLimitRecord>(this.rateKey(userId))) ?? {
        user_id: userId,
        minute_count: 0,
        day_count: 0,
        minute_window_start: 0,
        day_window_start: 0,
        per_min_limit: 0,
        per_day_limit: 0,
      }
    );
  }
}
