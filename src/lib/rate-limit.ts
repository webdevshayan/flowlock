/**
 * In-memory fixed-window rate limiter for sign-in attempts, keyed by client
 * IP. BEST-EFFORT BY DESIGN: the bucket lives in one process's memory, so on
 * serverless platforms (Vercel functions) each warm instance counts
 * separately and cold starts reset the counter. It blunts naive credential
 * stuffing from a single connection; real per-IP throttling belongs at the
 * edge/proxy layer. Deliberately not persisted — sessions are the durable
 * security boundary, this is just a throttle.
 */

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

export interface RateLimitResult {
  ok: boolean;
  /** Seconds until the window resets (for the Retry-After header). */
  retryAfterSeconds: number;
  remaining: number;
}

export function checkRateLimit(key: string, limit: number, windowMs: number): RateLimitResult {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (bucket === undefined || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, retryAfterSeconds: 0, remaining: limit - 1 };
  }
  bucket.count += 1;
  const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
  if (bucket.count > limit) {
    return { ok: false, retryAfterSeconds, remaining: 0 };
  }
  return { ok: true, retryAfterSeconds, remaining: limit - bucket.count };
}

/** A successful authentication clears the client's counter. */
export function clearRateLimit(key: string): void {
  buckets.delete(key);
}

/** For tests: drop every bucket. */
export function resetRateLimits(): void {
  buckets.clear();
}
