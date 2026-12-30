import { describe, expect, it } from 'vitest';
import { FixedWindowLimiter, type RateLimitStorage } from '../src/rateLimitCore.ts';

function memoryStorage(): RateLimitStorage {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return map.get(key) as T | undefined;
    },
    async put(key: string, value: unknown) {
      map.set(key, structuredClone(value));
    },
  };
}

describe('FixedWindowLimiter', () => {
  it('enforces per-minute limits, computes Retry-After, and resets after 60s', async () => {
    let clock = 1_700_000_000_000;
    const limiter = new FixedWindowLimiter(memoryStorage(), () => clock);

    expect((await limiter.check('u1', 2, 10)).allowed).toBe(true);
    clock += 10_000;
    expect((await limiter.check('u1', 2, 10)).allowed).toBe(true);

    const blocked = await limiter.check('u1', 2, 10);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe('rate_per_min');
    expect(blocked.retryAfterS).toBe(50);

    // Advance past the 60s minute window
    clock += 50_000;
    expect((await limiter.check('u1', 2, 10)).allowed).toBe(true);
  });

  it('enforces per-day limits across multiple minute windows and resets after 24h', async () => {
    let clock = 1_700_000_000_000;
    const limiter = new FixedWindowLimiter(memoryStorage(), () => clock);

    expect((await limiter.check('u1', 2, 3)).allowed).toBe(true);
    expect((await limiter.check('u1', 2, 3)).allowed).toBe(true);

    clock += 61_000;
    expect((await limiter.check('u1', 2, 3)).allowed).toBe(true);

    const dayBlocked = await limiter.check('u1', 2, 3);
    expect(dayBlocked.allowed).toBe(false);
    expect(dayBlocked.reason).toBe('rate_per_day');
    expect(dayBlocked.retryAfterS).toBeGreaterThan(80_000);

    // Advance past 24 hours
    clock += 86_400_000;
    expect((await limiter.check('u1', 2, 3)).allowed).toBe(true);
  });

  it('isolates state per user and exposes current counters via state()', async () => {
    const limiter = new FixedWindowLimiter(memoryStorage(), () => 1_700_000_000_000);

    expect((await limiter.check('u1', 1, 5)).allowed).toBe(true);
    expect((await limiter.check('u1', 1, 5)).allowed).toBe(false);
    expect((await limiter.check('u2', 1, 5)).allowed).toBe(true);

    const u1State = await limiter.state('u1');
    expect(u1State.minute_count).toBe(1);
    expect(u1State.day_count).toBe(1);

    const unknownState = await limiter.state('u-never-seen');
    expect(unknownState.minute_count).toBe(0);
    expect(unknownState.day_count).toBe(0);
  });
});
