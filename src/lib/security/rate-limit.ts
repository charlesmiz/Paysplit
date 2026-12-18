import { sql } from 'drizzle-orm';
import { withSystemAuthDbContext } from '../../db/index.ts';
import { rateLimitBuckets } from '../../db/schema.ts';

interface BucketEntry {
  timestamps: number[];
}

const buckets = new Map<string, BucketEntry>();

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Pure in-memory sliding-window rate limiter (used for unit tests and offline fallback).
 */
export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now(),
): RateLimitResult {
  const existing = buckets.get(key) ?? { timestamps: [] };
  const cutoff = now - windowMs;
  const recent = existing.timestamps.filter((ts) => ts > cutoff);

  if (recent.length >= limit) {
    const oldest = recent[0];
    const retryAfterMs = Math.max(1000, oldest + windowMs - now);
    buckets.set(key, { timestamps: recent });
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
    };
  }

  recent.push(now);
  buckets.set(key, { timestamps: recent });
  return {
    allowed: true,
    remaining: Math.max(0, limit - recent.length),
    retryAfterSeconds: 0,
  };
}

export function resetRateLimitStore(): void {
  buckets.clear();
}

/**
 * Distributed PostgreSQL-backed rate limiter (serverless-safe across Vercel serverless
 * cold starts and concurrent instances). Uses an atomic UPSERT on `rate_limit_buckets`.
 */
export async function consumeDbRateLimit(
  bucketKey: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitResult> {
  const now = new Date();
  const windowCutoff = new Date(now.getTime() - windowMs);

  const row = await withSystemAuthDbContext(async (tx) => {
    const [upserted] = await tx
      .insert(rateLimitBuckets)
      .values({
        bucketKey,
        windowStart: now,
        requestCount: 1,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: rateLimitBuckets.bucketKey,
        set: {
          windowStart: sql`CASE WHEN ${rateLimitBuckets.windowStart} <= ${windowCutoff} THEN ${now} ELSE ${rateLimitBuckets.windowStart} END`,
          requestCount: sql`CASE WHEN ${rateLimitBuckets.windowStart} <= ${windowCutoff} THEN 1 ELSE ${rateLimitBuckets.requestCount} + 1 END`,
          updatedAt: now,
        },
      })
      .returning({
        windowStart: rateLimitBuckets.windowStart,
        requestCount: rateLimitBuckets.requestCount,
      });

    return upserted;
  });

  if (row.requestCount > limit) {
    const expiresAtMs = row.windowStart.getTime() + windowMs;
    const retryAfterMs = Math.max(1000, expiresAtMs - now.getTime());
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
    };
  }

  return {
    allowed: true,
    remaining: Math.max(0, limit - row.requestCount),
    retryAfterSeconds: 0,
  };
}
