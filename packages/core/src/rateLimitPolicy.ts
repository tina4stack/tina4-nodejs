/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import { Log } from "./logger.js";

/*
 * The rate-limit policy: TINA4_RATE_LIMIT / TINA4_RATE_WINDOW read and checked
 * once at startup, the off switch, and the health/readiness paths that are
 * never counted. The limiter itself is in rateLimiter.ts.
 */

/** Defaults, the same in all four Tina4 frameworks. */
export const DEFAULT_RATE_LIMIT = 100;
export const DEFAULT_RATE_WINDOW = 60;
/** The values that switch limiting off, as for every Tina4 opt-out (ADR-0101). */
const OFF_VALUES = ["false", "0", "no", "off"];

/** TINA4_RATE_LIMIT or TINA4_RATE_WINDOW holds a value that cannot work. */
export class RateLimitConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitConfigError";
  }
}

/** The rate-limit policy, read once at startup. */
export interface RateLimitPolicy {
  /** false only when TINA4_RATE_LIMIT is false, 0, no or off */
  enabled: boolean;
  limit: number;
  windowSeconds: number;
  /** Health and readiness paths, never counted. */
  probePaths: Set<string>;
}

const warned = new Set<string>();

function logOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  try {
    Log.warning(message);
  } catch {
    // logging must never break a request
  }
}

function positiveInt(name: string, raw: string, what: string): number {
  const value = raw.trim();
  if (/^\d+$/.test(value) && parseInt(value, 10) > 0) return parseInt(value, 10);
  throw new RateLimitConfigError(
    `${name}=${JSON.stringify(raw)} is not valid: set it to a positive whole number of ${what}`
    + (name === "TINA4_RATE_LIMIT" ? ", or to off to switch rate limiting off." : "."),
  );
}

function normalisePath(path: string): string {
  // A loop, not a regex: the path is client input.
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return end === 0 ? "/" : path.slice(0, end);
}

/**
 * Read TINA4_RATE_LIMIT / TINA4_RATE_WINDOW. Throws RateLimitConfigError.
 *
 * On by default at 100 requests per 60 seconds. `false`, `0`, `no` or `off`
 * switches limiting off. Any other value that is not a positive whole number
 * is refused, naming the setting.
 */
export function parseRateLimitPolicy(env: NodeJS.ProcessEnv = process.env): RateLimitPolicy {
  const rawLimit = env.TINA4_RATE_LIMIT ?? "";
  const rawWindow = env.TINA4_RATE_WINDOW ?? "";
  const enabled = !OFF_VALUES.includes(rawLimit.trim().toLowerCase());
  const limit = !enabled || rawLimit.trim() === ""
    ? DEFAULT_RATE_LIMIT
    : positiveInt("TINA4_RATE_LIMIT", rawLimit, "requests per window");
  const windowSeconds = rawWindow.trim() === ""
    ? DEFAULT_RATE_WINDOW
    : positiveInt("TINA4_RATE_WINDOW", rawWindow, "seconds");
  const health = (env.TINA4_HEALTH_PATH ?? "").trim() || "/__health";
  const ready = (env.TINA4_READINESS_PATH ?? "").trim() || "/__ready";
  const probePaths = new Set([health, "/__health", "/health", ready, "/__ready", "/ready"].map(normalisePath));
  return { enabled, limit, windowSeconds, probePaths };
}

let loadedPolicy: RateLimitPolicy | null = null;

/** Read the policy once, at startup (startServer). Throws RateLimitConfigError. */
export function loadRateLimitPolicy(): RateLimitPolicy {
  loadedPolicy = parseRateLimitPolicy();
  if (!loadedPolicy.enabled) {
    logOnce("off", `TINA4_RATE_LIMIT=${process.env.TINA4_RATE_LIMIT ?? ""}: rate limiting disabled.`);
  }
  return loadedPolicy;
}

/**
 * The policy read at startup. Before anything has started (a script, or an
 * in-process TestClient with no server) it is read from the environment each
 * time, without being kept.
 */
export function currentRateLimitPolicy(): RateLimitPolicy {
  return loadedPolicy ?? parseRateLimitPolicy();
}

/** Forget the loaded policy and the logged-once ledger (for tests). */
export function resetRateLimitPolicy(): void {
  loadedPolicy = null;
  warned.clear();
}

/** A health or readiness probe, which is never counted. */
export function isRateLimitProbe(path: string | undefined): boolean {
  return currentRateLimitPolicy().probePaths.has(normalisePath((path ?? "").split("?")[0] ?? ""));
}
