/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/*
 * Rate limiting, as ADR-0049 settles it (amended 2026-12-08: OFF by default).
 *
 * The bucket: capacity = limit, refill = limit/window tokens a second on a
 * monotonic clock, one token per request; a refused request takes no token.
 * One coordinator per process owns the global policy's buckets: the
 * dispatcher's stage, RateLimiterMiddleware, rateLimiter() and RateLimiter()
 * without numbers all delegate to it, and one request is counted at most once.
 * The shared provider runs one Lua script (the same bytes in all four
 * frameworks, from rate_limit_contract.json) so the consume is atomic across
 * workers. A provider outage lets requests through, logs a bounded error and
 * reports the limiter degraded until the provider answers again; it never
 * falls back to process memory. The policy is read in rateLimitPolicy.ts.
 */

import type { Middleware, Tina4Request, Tina4Response } from "./types.js";
import { Log } from "./logger.js";
import { RespClient, type RespReply } from "./cache.js";
import { SecurityHeadersMiddleware, applyCorsForRefusal } from "./middleware.js";
import { resolveClientIp, trustedProxyNetworks } from "./trustedProxy.js";
import { Readiness } from "./readiness.js";
import {
  RateLimitConfigError, currentRateLimitPolicy, effectiveRateLimitWorkers, isRateLimitProbe, parseRateLimitPolicy,
  parseRateLimitUrl, redactRateLimitUrl, setLoadedRateLimitPolicy, validateRateLimitTopology,
  type RateLimitPolicy, type RateLimitUrl,
} from "./rateLimitPolicy.js";
export {
  DEFAULT_RATE_LIMIT, DEFAULT_RATE_WINDOW, DEFAULT_RATE_LIMIT_URL, RateLimitConfigError, parseRateLimitPolicy,
  parseRateLimitUrl, redactRateLimitUrl, currentRateLimitPolicy, isRateLimitProbe, effectiveRateLimitWorkers,
  validateRateLimitTopology,
} from "./rateLimitPolicy.js";
export type { RateLimitPolicy, RateLimitUrl } from "./rateLimitPolicy.js";

/** The bucket key of a client whose address is unknown: one stable sentinel, never header text. */
export const UNKNOWN_RATE_LIMIT_KEY = "ip:unknown";

/**
 * The shared provider's atomic consume. Byte-identical in the four frameworks
 * and in plan/v3/fixtures/rate_limit_contract.json (algorithm.redis_script).
 */
export const RATE_LIMIT_REDIS_SCRIPT = [
  "local limit = tonumber(ARGV[1])",
  "local window = tonumber(ARGV[2])",
  "local t = redis.call('TIME')",
  "local now = tonumber(t[1]) + tonumber(t[2]) / 1000000",
  "local s = redis.call('HMGET', KEYS[1], 'tokens', 'updated')",
  "local tokens = tonumber(s[1])",
  "local updated = tonumber(s[2])",
  "if tokens == nil or updated == nil then tokens = limit; updated = now end",
  "local elapsed = now - updated",
  "if elapsed < 0 then elapsed = 0 end",
  "tokens = math.min(limit, tokens + elapsed * limit / window)",
  "local allowed = 0",
  "if tokens >= 1 then tokens = tokens - 1; allowed = 1 end",
  "local full_in = (limit - tokens) * window / limit",
  "local retry = 0",
  "if allowed == 0 then retry = math.max(1, math.ceil((1 - tokens) * window / limit)) end",
  "local ttl = math.ceil(full_in * 1000)",
  "if ttl > 0 then",
  "  redis.call('HSET', KEYS[1], 'tokens', string.format('%.17g', tokens), 'updated', string.format('%.17g', now))",
  "  redis.call('PEXPIRE', KEYS[1], ttl)",
  "else",
  "  redis.call('DEL', KEYS[1])",
  "end",
  "return {allowed, math.floor(tokens), math.ceil(now + full_in), retry}",
].join("\n");

/** What the limiter decided for one request. */
export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Absolute Unix seconds at which the bucket is full again. */
  reset: number;
  /** Seconds until the next whole token; 0 when allowed, at least 1 when not. */
  retryAfter: number;
}

/** The shared provider did not answer. */
export class RateLimitProviderUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitProviderUnavailable";
  }
}

/** A bucket store: the memory one, the shared provider, or one of your own. */
export interface RateLimitStore {
  readonly scheme: string;
  consume(key: string, limit: number, window: number): RateLimitDecision | Promise<RateLimitDecision>;
  reset(key?: string): boolean | Promise<boolean>;
  ping(): void | Promise<void>;
  close(): void;
}

/** A bucket's state: [tokens, monotonic seconds it was last updated]. */
export type BucketState = [number, number];

/**
 * One consume on one bucket: [new state, decision].
 *
 * `state` is null for a full bucket. The clocks are arguments: the store
 * passes the real ones, the contract replays its recorded ones. The operation
 * order is the contract's, so the four frameworks round identically.
 */
export function bucketStep(
  state: BucketState | null, limit: number, window: number, monoNow: number, epochNow: number,
): [BucketState, RateLimitDecision] {
  let [tokens, updated] = state ?? [limit, monoNow];
  let elapsed = monoNow - updated;
  if (elapsed < 0) elapsed = 0;
  tokens = Math.min(limit, tokens + elapsed * limit / window);
  const allowed = tokens >= 1;
  if (allowed) tokens = tokens - 1;
  const fullIn = (limit - tokens) * window / limit;
  const retryAfter = allowed ? 0 : Math.max(1, Math.ceil((1 - tokens) * window / limit));
  const decision = { allowed, limit, remaining: Math.floor(tokens), reset: Math.ceil(epochNow + fullIn), retryAfter };
  return [[tokens, monoNow], decision];
}

const monotonicSeconds = (): number => performance.now() / 1000;

/** One process's buckets. O(1) per key; refilled buckets are swept at most once a window. */
export class MemoryRateLimitStore implements RateLimitStore {
  readonly scheme = "memory";
  /** key -> [tokens, updated, monotonic second it is full again] */
  private buckets = new Map<string, [number, number, number]>();
  private nextSweep = -Infinity;

  consume(key: string, limit: number, window: number, monoNow?: number, epochNow?: number): RateLimitDecision {
    const mono = monoNow ?? monotonicSeconds();
    const epoch = epochNow ?? Date.now() / 1000;
    if (mono >= this.nextSweep) {
      this.sweep(mono);
      this.nextSweep = mono + window;
    }
    const held = this.buckets.get(key);
    const [state, decision] = bucketStep(held ? [held[0], held[1]] : null, limit, window, mono, epoch);
    this.buckets.set(key, [state[0], state[1], state[1] + (limit - state[0]) * window / limit]);
    return decision;
  }

  /** Drop every bucket that has refilled: a full bucket carries no state. */
  private sweep(monoNow: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket[2] <= monoNow) this.buckets.delete(key);
    }
  }

  /** Forget one bucket (true when it existed), or every bucket. */
  reset(key?: string): boolean {
    if (key === undefined) {
      const had = this.buckets.size > 0;
      this.buckets.clear();
      return had;
    }
    return this.buckets.delete(key);
  }

  /** How many buckets are held. */
  size(): number {
    return this.buckets.size;
  }

  ping(): void {}

  close(): void {
    this.buckets.clear();
  }
}

/** The shared provider: one atomic script over Tina4's own RESP client, no driver. */
export class RedisRateLimitStore implements RateLimitStore {
  readonly scheme = "redis";
  private client: RespClient;

  constructor(readonly url: RateLimitUrl, timeoutMs = 2000) {
    this.client = new RespClient({
      host: url.host, port: url.port, db: url.db, username: url.username, password: url.password, timeoutMs,
    });
  }

  /** The stored key: <prefix>:<key>. */
  key(key: string): string {
    return `${this.url.prefix}:${key}`;
  }

  private async command(...args: (string | number)[]): Promise<RespReply> {
    let reply: RespReply;
    try {
      reply = await this.client.command(...args);
    } catch (error) {
      this.client.close();
      throw new RateLimitProviderUnavailable((error as Error).message || String(error));
    }
    if (reply instanceof Error) {
      this.client.close();
      throw new RateLimitProviderUnavailable(reply.message);
    }
    return reply;
  }

  async consume(key: string, limit: number, window: number): Promise<RateLimitDecision> {
    const reply = await this.command("EVAL", RATE_LIMIT_REDIS_SCRIPT, 1, this.key(key), limit, String(window));
    if (!Array.isArray(reply) || reply.length !== 4) throw new RateLimitProviderUnavailable("unexpected reply from the provider");
    const [allowed, remaining, reset, retryAfter] = reply.map((value) => Number(value));
    return { allowed: allowed === 1, limit, remaining, reset, retryAfter };
  }

  async reset(key?: string): Promise<boolean> {
    if (key === undefined) return false;
    return Number(await this.command("DEL", this.key(key))) > 0;
  }

  async ping(): Promise<void> {
    if ((await this.command("PING")) !== "PONG") throw new RateLimitProviderUnavailable("the provider did not answer PING");
  }

  close(): void {
    this.client.close();
  }
}

/** The store TINA4_RATE_LIMIT_URL names. */
export function buildRateLimitStore(url: string): RateLimitStore {
  const parsed = parseRateLimitUrl(url);
  return parsed.scheme === "memory" ? new MemoryRateLimitStore() : new RedisRateLimitStore(parsed);
}

/** The one owner of the global policy's buckets in this process. */
/** A provider's error text on one log line: its reply is network data, so control characters go. */
function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ");
}

export class RateLimitCoordinator {
  /** Seconds between two outage diagnostics, so an outage cannot flood the log. */
  static OUTAGE_LOG_INTERVAL = 60;
  readonly store: RateLimitStore;
  degraded = false;
  private nextOutageLog = -Infinity;

  constructor(readonly policy: RateLimitPolicy, store?: RateLimitStore) {
    this.store = store ?? buildRateLimitStore(policy.url);
  }

  /** Take one token for `key`. null means the provider is down: let the request through. */
  async consume(key: string, limit?: number, window?: number): Promise<RateLimitDecision | null> {
    let decision: RateLimitDecision;
    try {
      decision = await this.store.consume(key, limit ?? this.policy.limit, window ?? this.policy.windowSeconds);
    } catch (error) {
      if (!(error instanceof RateLimitProviderUnavailable)) throw error;
      this.outage(error);
      return null;
    }
    if (this.degraded) {
      this.degraded = false;
      Log.info("Rate-limit provider answered again; limiting resumed.");
    }
    return decision;
  }

  private outage(error: Error): void {
    this.degraded = true;
    const now = monotonicSeconds();
    if (now < this.nextOutageLog) return;
    this.nextOutageLog = now + RateLimitCoordinator.OUTAGE_LOG_INTERVAL;
    Log.error(`Rate-limit provider ${redactRateLimitUrl(this.policy.url)} is unavailable `
      + `(${oneLine(redactRateLimitUrl(error.message))}); requests are allowed until it answers.`);
  }

  close(): void {
    this.store.close();
  }
}

let coordinatorInstance: RateLimitCoordinator | null = null;
const loggedOnce = new Set<string>();

function logOnce(key: string, level: "info" | "warning", message: string): void {
  if (loggedOnce.has(key)) return;
  loggedOnce.add(key);
  try {
    Log[level](message);
  } catch {
    // logging must never break a request
  }
}

function replaceCoordinator(next: RateLimitCoordinator | null): void {
  const old = coordinatorInstance;
  coordinatorInstance = next;
  if (old !== null && old !== next) old.close();
}

async function pingProvider(coordinator: RateLimitCoordinator, policy: RateLimitPolicy): Promise<void> {
  try {
    await coordinator.store.ping();
  } catch (error) {
    coordinator.close();
    if (!(error instanceof RateLimitProviderUnavailable)) throw error;
    throw new RateLimitConfigError(
      `TINA4_RATE_LIMIT_URL=${JSON.stringify(redactRateLimitUrl(policy.url))} is unreachable `
      + `(${redactRateLimitUrl(error.message)}). Start the provider, fix the URL, or use memory:// with one worker.`,
    );
  }
}

/**
 * Read and check the policy once, at startup (startServer). Throws
 * RateLimitConfigError naming the setting.
 *
 * With limiting on this also checks the topology and that a shared provider
 * answers, so a deployment that cannot hold its quota never starts.
 */
export async function loadRateLimitPolicy(): Promise<RateLimitPolicy> {
  const policy = parseRateLimitPolicy();
  const workers = effectiveRateLimitWorkers();
  validateRateLimitTopology(policy.enabled, policy.url, workers);
  const coordinator = new RateLimitCoordinator(policy);
  if (policy.enabled) await pingProvider(coordinator, policy);
  replaceCoordinator(coordinator);
  setLoadedRateLimitPolicy(policy);
  if (policy.enabled && parseRateLimitUrl(policy.url).scheme !== "memory") {
    // A shared provider is an ACTIVATED dependency, so it gates readiness
    // (ADR-0046 decision D). The check reads the degraded flag only: no
    // network call, so it can never be the slow part of a probe.
    Readiness._registerFramework("rate_limit", rateLimitReadinessCheck);
  }
  if (policy.off) {
    logOnce("off", "warning", `TINA4_RATE_LIMIT=${process.env.TINA4_RATE_LIMIT ?? ""}: rate limiting disabled.`);
  } else if (policy.enabled) {
    logOnce(`on:${policy.limit}:${policy.windowSeconds}:${policy.url}`, "info",
      `Rate limiting on: ${policy.limit} per ${policy.windowSeconds}s, store ${parseRateLimitUrl(policy.url).scheme}, `
      + `${trustedProxyNetworks().length} trusted proxy entries, ${workers} worker(s).`);
  }
  return policy;
}

/** The process's one coordinator, built from the current policy on first use. */
export function rateLimitCoordinator(): RateLimitCoordinator {
  if (coordinatorInstance === null) coordinatorInstance = new RateLimitCoordinator(currentRateLimitPolicy());
  return coordinatorInstance;
}

/** True while the shared provider is unreachable (a readiness signal). */
export function isRateLimitDegraded(): boolean {
  return coordinatorInstance !== null && coordinatorInstance.degraded;
}

/** The framework `rate_limit` readiness check: ready unless degraded. */
function rateLimitReadinessCheck(): boolean {
  return !isRateLimitDegraded();
}

/** Forget the loaded policy, its buckets and the logged-once ledger (for tests). */
export function resetRateLimitPolicy(): void {
  replaceCoordinator(null);
  setLoadedRateLimitPolicy(null);
  loggedOnce.clear();
}

type RequestLike = {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string } | null;
  path?: string;
  method?: string;
};

/** The bucket key: ip:<canonical client address>, from the port's one client-IP resolver. */
export function rateLimitKey(req: RequestLike): string {
  const ip = resolveClientIp(req.headers ?? {}, req.socket?.remoteAddress ?? "");
  return ip ? `ip:${ip}` : UNKNOWN_RATE_LIMIT_KEY;
}

/** The canonical 429 body (rate_limit_contract.json wire.denied). */
export function deniedRateLimitBody(decision: RateLimitDecision): string {
  return JSON.stringify({ error: "Too Many Requests", status: 429, retry_after: decision.retryAfter });
}

/** The framework-owned rate fields, replacing anything a route set. */
export function applyRateLimitHeaders(res: Tina4Response, decision: RateLimitDecision): void {
  if (res.raw.headersSent) return;
  res.raw.setHeader("X-RateLimit-Limit", String(decision.limit));
  res.raw.setHeader("X-RateLimit-Remaining", String(decision.remaining));
  res.raw.setHeader("X-RateLimit-Reset", String(decision.reset));
}

/** Turn `res` into the canonical 429. The finaliser strips the body of a HEAD. */
export function writeRateLimitDenied(res: Tina4Response, decision: RateLimitDecision): void {
  res.header("Cache-Control", "no-store");
  res.header("Retry-After", String(decision.retryAfter));
  applyRateLimitHeaders(res, decision);
  res.binary(Buffer.from(deniedRateLimitBody(decision)), 429, "application/json");
}

// The decision taken for a request, so it is counted at most once.
const decisions = new WeakMap<object, RateLimitDecision | null>();

/** The decision already taken for this request, or undefined. */
export function rateLimitDecisionFor(req: object): RateLimitDecision | null | undefined {
  return decisions.get(req);
}

/**
 * The global policy's decision for this request, consumed at most once.
 *
 * The dispatcher's stage and any registered RateLimiterMiddleware share the
 * one coordinator, and a second call for the same request returns the first
 * answer instead of taking a second token. null: not limited (off, a probe,
 * or the provider is down).
 */
export async function decideRateLimit(req: RequestLike): Promise<RateLimitDecision | null> {
  if (decisions.has(req)) return decisions.get(req) ?? null;
  // Claim the slot first, so a concurrent second call cannot take a second token.
  decisions.set(req, null);
  let decision: RateLimitDecision | null = null;
  if (!currentRateLimitPolicy().off && !isRateLimitProbe(req.path)) {
    decision = await rateLimitCoordinator().consume(rateLimitKey(req));
  }
  decisions.set(req, decision);
  return decision;
}

/** Answer a decision on the response: the rate fields when allowed, the 429 when not. False when refused. */
function answer(res: Tina4Response, decision: RateLimitDecision | null): boolean {
  if (decision === null) return true;
  if (decision.allowed) {
    applyRateLimitHeaders(res, decision);
    return true;
  }
  writeRateLimitDenied(res, decision);
  return false;
}

/** Configuration for a route's own limiter. */
export interface RateLimiterConfig {
  /** A route's own limit. None (and no windowSeconds) means the global policy. */
  limit?: number;
  /** A route's own window, in seconds. */
  windowSeconds?: number;
  /** @deprecated Ignored: the store sweeps refilled buckets itself, at most once a window. */
  cleanupIntervalMs?: number;
}

function ownNumbers(config: RateLimiterConfig | undefined): { limit: number; window: number } | null {
  if (config?.limit === undefined && config?.windowSeconds === undefined) {
    parseRateLimitPolicy(); // an invalid environment is refused here too
    return null;
  }
  const policy = currentRateLimitPolicy();
  const limit = config.limit ?? policy.limit;
  const window = config.windowSeconds ?? policy.windowSeconds;
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RateLimitConfigError(`RateLimiter limit=${limit} is not a positive whole number.`);
  if (!Number.isFinite(window) || window <= 0) throw new RateLimitConfigError(`RateLimiter window=${window} is not a number of seconds above zero.`);
  return { limit, window };
}

/**
 * Rate-limit middleware and service API.
 *
 * `new RateLimiter()` (no numbers) is the global policy: it delegates to the
 * process's one coordinator, so registering it on a route never adds a second
 * quota. `new RateLimiter({ limit, windowSeconds })` is a route's own limit:
 * the same bucket algorithm with its own buckets, keyed by the same canonical
 * client address. Both stand down when TINA4_RATE_LIMIT is switched off.
 */
export class RateLimiter {
  private readonly own: { limit: number; window: number } | null;
  private readonly store: MemoryRateLimitStore | null;

  constructor(config?: RateLimiterConfig) {
    this.own = ownNumbers(config);
    this.store = this.own ? new MemoryRateLimitStore() : null;
  }

  get limit(): number {
    return this.own?.limit ?? currentRateLimitPolicy().limit;
  }

  get window(): number {
    return this.own?.window ?? currentRateLimitPolicy().windowSeconds;
  }

  /** Take one token for an address. {allowed, limit, remaining, reset (absolute Unix seconds), retryAfter}. */
  async check(ip: string): Promise<RateLimitDecision> {
    const key = ip ? `ip:${ip}` : UNKNOWN_RATE_LIMIT_KEY;
    if (this.store && this.own) return this.store.consume(key, this.own.limit, this.own.window);
    const decision = await rateLimitCoordinator().consume(key);
    return decision ?? { allowed: true, limit: this.limit, remaining: this.limit, reset: 0, retryAfter: 0 };
  }

  /** Clear every bucket this limiter holds. */
  async reset(): Promise<void> {
    if (this.store) this.store.reset();
    else await rateLimitCoordinator().store.reset();
  }

  /** Count the request; true when it may go on, false when the canonical 429 was answered. */
  async admit(request: Tina4Request, response: Tina4Response): Promise<boolean> {
    if (currentRateLimitPolicy().off || isRateLimitProbe(request.path)) return true;
    const decision = this.store && this.own
      ? this.store.consume(rateLimitKey(request), this.own.limit, this.own.window)
      : await decideRateLimit(request);
    return answer(response, decision);
  }

  /** Count the request and, when it is over the limit, answer the canonical 429. Probes pass untouched. */
  async apply(request: Tina4Request, response: Tina4Response): Promise<[Tina4Request, Tina4Response]> {
    await this.admit(request, response);
    return [request, response];
  }

  /** Middleware hook - enforces the limit before the route handler. */
  beforeRateLimit(request: Tina4Request, response: Tina4Response): Promise<[Tina4Request, Tina4Response]> {
    return this.apply(request, response);
  }
}

/**
 * Rate-limit middleware (function form).
 *
 * `rateLimiter()` is the global policy, delegating to the one coordinator;
 * `rateLimiter({ limit, windowSeconds })` is a route's own limit. Health and
 * readiness probes are never counted, and TINA4_RATE_LIMIT=false/0/no/off makes
 * either a pass-through. The key is the client address from the one resolver:
 * X-Forwarded-For counts only from TINA4_TRUSTED_PROXIES.
 *
 * Response headers: X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset
 * (absolute Unix seconds the bucket is full again), and on the 429 Retry-After
 * and Cache-Control: no-store.
 */
export function rateLimiter(config?: RateLimiterConfig): Middleware {
  const limiter = new RateLimiter(config);
  const middleware: Middleware = async (req, res, next) => {
    if (await limiter.admit(req as Tina4Request, res as Tina4Response)) next();
  };
  return middleware;
}

/**
 * The global rate limit as class middleware (ADR-0049).
 *
 * Delegates to the process's one coordinator: registering it on a route while
 * the global limiter is on never takes a second token for the same request,
 * and it keeps no bucket store of its own. Configured by TINA4_RATE_LIMIT (off
 * by default; true or a positive number turns it on), TINA4_RATE_WINDOW
 * (default 60s), TINA4_RATE_LIMIT_URL and TINA4_TRUSTED_PROXIES, read once at
 * startup. Health and readiness probes are never counted.
 *
 * Usage:
 *   Router.use(RateLimiterMiddleware);
 *   post("/login", handler, [RateLimiterMiddleware]);
 */
export class RateLimiterMiddleware {
  private static limiter: RateLimiter | null = null;

  private static global(): RateLimiter {
    RateLimiterMiddleware.limiter ??= new RateLimiter();
    return RateLimiterMiddleware.limiter;
  }

  static beforeRateLimit(req: Tina4Request, res: Tina4Response): Promise<[Tina4Request, Tina4Response]> {
    return RateLimiterMiddleware.global().apply(req, res);
  }

  /** Take one token for an address from the global quota. Returns [allowed, info]. */
  static async check(ip: string): Promise<[boolean, RateLimitDecision & { window: number }]> {
    const limiter = RateLimiterMiddleware.global();
    const decision = await limiter.check(ip);
    return [decision.allowed, { ...decision, window: limiter.window }];
  }
}

/** A valid CORS preflight: OPTIONS with an Origin AND an Access-Control-Request-Method. */
export function isValidPreflight(req: Tina4Request): boolean {
  return (req.method ?? "").toUpperCase() === "OPTIONS"
    && String(req.headers.origin ?? "") !== ""
    && String(req.headers["access-control-request-method"] ?? "") !== "";
}

/**
 * The global rate limit (ADR-0049). Runs only when TINA4_RATE_LIMIT turns it
 * on, before the dev gate, the middleware, route matching and the auth gate.
 * Health and readiness probes and a valid CORS preflight are never counted.
 * Returns true when it answered the canonical 429, which carries the CORS
 * headers for an allowed Origin and the security headers every refusal gets.
 */
export async function rateLimitStage(req: Tina4Request, res: Tina4Response): Promise<boolean> {
  if (!currentRateLimitPolicy().enabled || isValidPreflight(req)) return false;
  const decision = await decideRateLimit(req);
  if (decision === null) return false;
  if (decision.allowed) {
    // Now, so a stream that commits early carries them; again at the end.
    applyRateLimitHeaders(res, decision);
    return false;
  }
  writeRateLimitDenied(res, decision);
  applyCorsForRefusal(req, res);
  SecurityHeadersMiddleware.beforeSecurity(req, res);
  return true;
}

/**
 * Write the X-RateLimit-* fields last (ADR-0049). They are framework-owned
 * while the limiter is on: whatever a route or middleware set under those
 * names is replaced with the decision taken for this request.
 */
export function rateLimitFinalHeaders(req: Tina4Request, res: Tina4Response): void {
  const decision = rateLimitDecisionFor(req);
  if (decision) applyRateLimitHeaders(res, decision);
}
