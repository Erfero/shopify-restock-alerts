/**
 * Fixed-window rate limiter kept in memory. Enough for one instance; with several
 * instances the counters move to Redis (same interface).
 */
export function createRateLimiter(options: { limit: number; windowMs: number; now: () => number }) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  return {
    /** Returns true when the call is allowed. */
    take(key: string): boolean {
      const t = options.now();
      const entry = hits.get(key);
      if (!entry || entry.resetAt <= t) {
        hits.set(key, { count: 1, resetAt: t + options.windowMs });
        if (hits.size > 10_000) {
          for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k);
        }
        return true;
      }
      entry.count++;
      return entry.count <= options.limit;
    },
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;
