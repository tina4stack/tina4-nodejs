/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import type { Middleware, Tina4Request, Tina4Response } from "./types.js";
import { resolveClientIp } from "./trustedProxy.js";
import { currentRateLimitPolicy, isRateLimitProbe, parseRateLimitPolicy, resetRateLimitPolicy } from "./rateLimitPolicy.js";
export {
  DEFAULT_RATE_LIMIT, DEFAULT_RATE_WINDOW, RateLimitConfigError, parseRateLimitPolicy, loadRateLimitPolicy,
  currentRateLimitPolicy, resetRateLimitPolicy, isRateLimitProbe,
} from "./rateLimitPolicy.js";
export type { RateLimitPolicy } from "./rateLimitPolicy.js";

/** Outcome of one sliding-window step. */
export interface WindowHit {
  allowed: boolean;
  /** Requests in the window, including this one when allowed. */
  count: number;
  /** The first request still in the window (ms). */
  oldest: number;
}

/** Drop addresses whose window has passed. */
export function sweepExpired(store: Map<string, number[]>, cutoff: number): void {
  for (const [ip, timestamps] of store) {
    if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff) store.delete(ip);
  }
}

/** One sliding-window step for one address. */
export function slidingWindowHit(store: Map<string, number[]>, ip: string, limit: number, windowMs: number, now: number): WindowHit {
  const cutoff = now - windowMs;
  const timestamps = (store.get(ip) ?? []).filter((t) => t > cutoff);
  store.set(ip, timestamps);
  if (timestamps.length >= limit) {
    return { allowed: false, count: timestamps.length, oldest: timestamps[0] };
  }
  timestamps.push(now);
  return { allowed: true, count: timestamps.length, oldest: timestamps[0] };
}

/** How often a table is swept: once a window. */
export function sweepIntervalMs(windowSeconds: number): number {
  return windowSeconds * 1000;
}

/** Configuration for the rate limiter */
export interface RateLimiterConfig {
  /** Maximum number of requests per window. Default: 100 (or TINA4_RATE_LIMIT env) */
  limit?: number;
  /** Window duration in seconds. Default: 60 (or TINA4_RATE_WINDOW env) */
  windowSeconds?: number;
  /** Cleanup interval in milliseconds. Default: the window */
  cleanupIntervalMs?: number;
}

/**
 * Create a rate limiter middleware using a sliding window algorithm.
 * Tracks requests per IP in an in-memory Map, swept once a window.
 *
 * startServer() attaches one globally, so limiting is on by default; it runs
 * before route matching, so a 404 counts too. Health and readiness probes are
 * never counted. TINA4_RATE_LIMIT=false/0/no/off makes it a pass-through; a
 * limiter given its own `limit` keeps counting.
 *
 * The key is the client address: X-Forwarded-For counts only from
 * TINA4_TRUSTED_PROXIES, so list your proxy there or every client behind it
 * shares one limit. Known limitation until Feature 35 (ADR-0049): counts are
 * per process, so each cluster worker counts on its own.
 *
 * Response headers:
 *   X-RateLimit-Limit     — Maximum requests per window
 *   X-RateLimit-Remaining — Requests remaining in the current window
 *   X-RateLimit-Reset     — Unix timestamp (seconds) when the window resets
 *   Retry-After           — Seconds to wait (only when rate limited)
 *
 * Returns 429 Too Many Requests when the limit is exceeded.
 */
export function rateLimiter(config?: RateLimiterConfig): Middleware {
  const policy = currentRateLimitPolicy();
  const limit = config?.limit ?? policy.limit;
  const windowSeconds = config?.windowSeconds ?? policy.windowSeconds;
  const cleanupIntervalMs = config?.cleanupIntervalMs ?? sweepIntervalMs(windowSeconds);

  // Switched off by the environment, unless this limiter was given its own number.
  if (!policy.enabled && config?.limit === undefined) {
    const passThrough: Middleware = (_req, _res, next) => next();
    return passThrough;
  }

  const windowMs = windowSeconds * 1000;
  const store = new Map<string, number[]>();

  // Periodic cleanup of expired entries
  const cleanupTimer = setInterval(() => sweepExpired(store, Date.now() - windowMs), cleanupIntervalMs);

  // Don't let the cleanup timer keep the process alive
  if (cleanupTimer.unref) {
    cleanupTimer.unref();
  }

  const middleware: Middleware = (req, res, next) => {
    if (isRateLimitProbe(req.path)) {
      next();
      return;
    }
    const now = Date.now();

    // Client key. X-Forwarded-For is honoured ONLY when the socket peer is a
    // declared trusted proxy (TINA4_TRUSTED_PROXIES) - otherwise any client
    // could pick its own bucket, and pick someone else's. ADR-0019.
    //
    // This derived the key itself rather than reading req.ip, and its
    // `typeof forwarded === "string"` test meant a REPEATED header (which
    // arrives as an array) silently fell through to the socket address -
    // inconsistent with req.ip, which did read the array.
    const ip = resolveClientIp(req.headers, req.socket?.remoteAddress ?? "") || "unknown";

    const hit = slidingWindowHit(store, ip, limit, windowMs, now);
    const resetTimestamp = Math.ceil((hit.oldest + windowMs) / 1000);

    // Set rate limit headers
    res.header("X-RateLimit-Limit", String(limit));
    res.header("X-RateLimit-Remaining", String(Math.max(0, limit - hit.count)));
    res.header("X-RateLimit-Reset", String(resetTimestamp));

    if (!hit.allowed) {
      // Rate limited
      const retryAfter = Math.max(1, resetTimestamp - Math.ceil(now / 1000));
      res.header("Retry-After", String(retryAfter));
      res.header("X-RateLimit-Remaining", "0");
      res({
        error: "Too Many Requests",
        statusCode: 429,
        message: `Rate limit exceeded. Try again in ${retryAfter} seconds.`,
      }, 429);
      return;
    }

    next();
  };
  return middleware;
}

/** Rate limit check result */
export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  reset: number;
  retryAfter?: number;
}

/**
 * Class-based rate limiter with check/reset/apply methods.
 * Matches the Python/PHP/Ruby API surface.
 */
export class RateLimiter {
  readonly limit: number;
  readonly window: number;
  private store = new Map<string, number[]>();
  private lastSweep = Date.now();

  /** Numbers given here are used as they are; the rest are read from the environment now. */
  constructor(config?: RateLimiterConfig) {
    const policy = config?.limit !== undefined && config?.windowSeconds !== undefined ? null : parseRateLimitPolicy();
    this.limit = config?.limit ?? policy!.limit;
    this.window = config?.windowSeconds ?? policy!.windowSeconds;
  }

  /** Forget the loaded policy and which settings were logged (for tests). */
  static resetWarnings(): void {
    resetRateLimitPolicy();
  }

  /** Check if a request from the given IP is allowed. */
  check(ip: string): RateLimitResult {
    const now = Date.now();
    const windowMs = this.window * 1000;
    if (now - this.lastSweep >= sweepIntervalMs(this.window)) {
      sweepExpired(this.store, now - windowMs);
      this.lastSweep = now;
    }

    const hit = slidingWindowHit(this.store, ip, this.limit, windowMs, now);
    const resetTime = Math.ceil((hit.oldest + windowMs) / 1000);

    if (!hit.allowed) {
      const retryAfter = Math.max(1, resetTime - Math.ceil(now / 1000));
      return { allowed: false, limit: this.limit, remaining: 0, reset: resetTime, retryAfter };
    }

    return {
      allowed: true,
      limit: this.limit,
      remaining: this.limit - hit.count,
      reset: resetTime,
    };
  }

  /** Clear all tracked request data. */
  reset(): void {
    this.store.clear();
  }

  /** Apply rate limiting to a request/response pair. Sets headers and 429 if exceeded. Probes pass untouched. */
  apply(request: Tina4Request, response: Tina4Response): [Tina4Request, Tina4Response] {
    if (isRateLimitProbe(request.path)) return [request, response];
    const ip = request.ip ?? "unknown";
    const result = this.check(ip);

    response.header("X-RateLimit-Limit", String(result.limit));
    response.header("X-RateLimit-Remaining", String(result.remaining));
    response.header("X-RateLimit-Reset", String(result.reset));

    if (!result.allowed) {
      response.header("Retry-After", String(result.retryAfter ?? 1));
      response({ error: "Too Many Requests", retryAfter: result.retryAfter }, 429);
    }

    return [request, response];
  }

  /** Middleware hook — enforces rate limiting before the route handler. */
  beforeRateLimit(request: Tina4Request, response: Tina4Response): [Tina4Request, Tina4Response] {
    return this.apply(request, response);
  }
}
