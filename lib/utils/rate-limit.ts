/**
 * lib/utils/rate-limit.ts — Lightweight Sliding-Window Rate Limiter
 *
 * Protects unauthenticated public endpoints (/apply, /api/certificates/verify,
 * /api/meetings/guest/*) against brute-force enumeration and spam bursts.
 * Includes automatic stale-entry eviction to prevent unbounded memory growth.
 */

import type { NextRequest } from 'next/server';

interface RateLimitEntry {
  timestamps: number[];
}

const buckets = new Map<string, RateLimitEntry>();
const MAX_KEYS = 5000;

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export function getClientIp(request: NextRequest | Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'unknown';
}

export function checkRateLimit(
  bucketKey: string,
  limit: number,
  windowMs: number
): RateLimitResult {
  const now = Date.now();
  const windowStart = now - windowMs;

  // Periodic eviction to bound memory
  if (buckets.size > MAX_KEYS) {
    for (const [k, entry] of buckets.entries()) {
      const recent = entry.timestamps.filter((t) => t > windowStart);
      if (recent.length === 0) {
        buckets.delete(k);
      } else {
        entry.timestamps = recent;
      }
    }
  }

  const existing = buckets.get(bucketKey);
  const recent = existing ? existing.timestamps.filter((t) => t > windowStart) : [];

  if (recent.length >= limit) {
    const oldest = recent[0] ?? now;
    const retryAfterMs = Math.max(1000, oldest + windowMs - now);
    buckets.set(bucketKey, { timestamps: recent });
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
    };
  }

  recent.push(now);
  buckets.set(bucketKey, { timestamps: recent });

  return {
    allowed: true,
    remaining: Math.max(0, limit - recent.length),
    retryAfterSeconds: 0,
  };
}
