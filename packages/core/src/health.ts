/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Health and readiness: the system-route tier (ADR-0046).
 *
 * Liveness (`/__health` + `/health`) and readiness (`/__ready` + `/ready`) are
 * SYSTEM routes, not entries in the application route table. The dispatcher
 * answers them first: before the session load, CORS, rate limiting, every
 * application middleware (global, group, route; before and after), the auth
 * gate and route matching. No application code can turn a probe into a 503 or
 * shadow it with a catch-all. Only framework transport touches them: the
 * request id, the security headers and the request log.
 *
 * Liveness answers "can this process serve at all": 200 whenever it runs.
 * Readiness answers "can this instance serve its workload now": it runs every
 * registered check (readiness.ts) against one deadline and answers 503 if any
 * failed. Liveness restarts a pod; readiness only withdraws traffic.
 *
 * The contract is health_contract.json version 3 in tina4-documentation.
 */
import type { Tina4Request, Tina4Response, RouteDefinition } from "./types.js";
import { isDebugMode } from "./errorOverlay.js";
import { Readiness } from "./readiness.js";
import { isShuttingDown } from "./shutdown.js";
import { rtrimSlashes } from "./slashTrim.js";

export const HEALTH_DEFAULT = "/__health";
export const HEALTH_ALIAS = "/health";
export const READY_DEFAULT = "/__ready";
export const READY_ALIAS = "/ready";
export const READINESS_TIMEOUT_DEFAULT = 5;

/** The methods a system route answers itself, in Allow-header order. */
export const SYSTEM_ROUTE_ALLOW = "GET, HEAD, OPTIONS";

const SEGMENT = /^[A-Za-z0-9._~-]+$/;

/** A system-route setting that cannot work. Thrown at startup, which stops the boot. */
export class SystemRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SystemRouteError";
  }
}

/**
 * Return `value` when it is a valid literal system path, else throw naming
 * `variable`.
 *
 * Absolute, exactly one leading '/', one or more segments of
 * `[A-Za-z0-9._~-]`, none of them '.' or '..'. Nothing is trimmed and no '/' is
 * inserted: a value that needs repair is a typo, and a probe pointed at a path
 * nobody serves fails quietly in production.
 */
export function validateSystemPath(variable: string, value: string): string {
  const segments = value.startsWith("/") ? value.slice(1).split("/") : null;
  if (segments === null || segments.some((s) => !SEGMENT.test(s) || s === "." || s === "..")) {
    throw new SystemRouteError(
      `${variable}=${JSON.stringify(value)} is not a valid system path: use an absolute path `
      + `such as /__health, made of letters, digits and . _ ~ - between single slashes, `
      + `with no trailing slash, spaces, parameters or query`,
    );
  }
  return value;
}

/** The resolved system paths for one server instance. */
export interface SystemPaths {
  health: string;
  ready: string;
  healthPaths: ReadonlySet<string>;
  readyPaths: ReadonlySet<string>;
  all: ReadonlySet<string>;
}

/** Read and validate both paths. An unset or EMPTY variable selects the default. */
export function resolveSystemPaths(env: NodeJS.ProcessEnv = process.env): SystemPaths {
  const rawHealth = env.TINA4_HEALTH_PATH ?? "";
  const rawReady = env.TINA4_READINESS_PATH ?? "";
  const health = rawHealth === "" ? HEALTH_DEFAULT : validateSystemPath("TINA4_HEALTH_PATH", rawHealth);
  const ready = rawReady === "" ? READY_DEFAULT : validateSystemPath("TINA4_READINESS_PATH", rawReady);
  const healthPaths = new Set([health, HEALTH_ALIAS]);
  const readyPaths = new Set([ready, READY_ALIAS]);
  const clash = [...healthPaths].filter((p) => readyPaths.has(p)).sort()[0];
  if (clash !== undefined) {
    throw new SystemRouteError(
      `TINA4_HEALTH_PATH and TINA4_READINESS_PATH both claim ${clash}: liveness `
      + `(/health, ${health}) and readiness (/ready, ${ready}) must not share a path`,
    );
  }
  return { health, ready, healthPaths, readyPaths, all: new Set([...healthPaths, ...readyPaths]) };
}

/** `TINA4_READINESS_TIMEOUT` in seconds: a finite number above zero, default 5. */
export function resolveReadinessTimeout(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TINA4_READINESS_TIMEOUT ?? "";
  if (raw === "") return READINESS_TIMEOUT_DEFAULT;
  // Number() reads " " as 0, "0x10" as 16 and "Infinity" as a number; the
  // literal grammar below admits only a plain decimal, so none slips through.
  // Unambiguous (the '.' is required inside its group), so it is linear.
  const trimmed = raw.trim();
  const value = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isFinite(value) || value <= 0) {
    throw new SystemRouteError(
      `TINA4_READINESS_TIMEOUT=${JSON.stringify(raw)} is not valid: set it to a number of `
      + `seconds greater than zero, such as 5`,
    );
  }
  return value;
}

/**
 * One server instance's system routes: the paths and the readiness deadline,
 * fixed when the server starts, and the ONE monotonic start point its uptime
 * is measured from. Nothing re-stamps it: registering routes later, or another
 * server starting in the same process, leaves this instance's uptime alone.
 */
export class SystemRoutes {
  readonly paths: SystemPaths;
  readonly timeoutSeconds: number;
  private readonly startedAt: bigint;

  constructor(env: NodeJS.ProcessEnv = process.env, startedAt: bigint = process.hrtime.bigint()) {
    this.paths = resolveSystemPaths(env);
    this.timeoutSeconds = resolveReadinessTimeout(env);
    this.startedAt = startedAt;
  }

  /**
   * Seconds since the instance started, on the monotonic clock, rounded to 2
   * decimal places. The wall clock jumps when NTP corrects it or an operator
   * sets it, which made uptime go backwards; a monotonic clock cannot.
   */
  uptime(): number {
    const elapsedNs = process.hrtime.bigint() - this.startedAt;
    const seconds = Number(elapsedNs / 1000n) / 1e6;
    return Math.max(0, Math.round(seconds * 100) / 100);
  }

  /**
   * The system path `rawPath` addresses, or null. The configured paths are
   * strict literals; the REQUEST path is matched the way the router matches it,
   * so `/health/` still reaches `/health`.
   */
  pathOf(rawPath: string): string | null {
    // rtrimSlashes, never /\/+$/: this runs on every request path, and that
    // regex backtracks quadratically on a long run of '/' in V8.
    const path = rawPath.length > 1 ? rtrimSlashes(rawPath) || "/" : rawPath;
    return this.paths.all.has(path) ? path : null;
  }
}

let current: SystemRoutes | null = null;

/**
 * Resolve the system paths and the readiness deadline for a server that is
 * starting. Called after dotenv is loaded, so a .env value is honoured and the
 * OS still wins. Throws SystemRouteError, which stops the start.
 */
export function configureSystemRoutes(env: NodeJS.ProcessEnv = process.env): SystemRoutes {
  current = new SystemRoutes(env);
  return current;
}

/** The start point for a dispatcher reached before any server started. */
const UNSTARTED_AT = process.hrtime.bigint();

/**
 * The system routes of the server started last. Before one starts (an embedded
 * handle() or a TestClient with no server) they are read from the environment
 * each time, without being kept, and the uptime counts from module load.
 */
export function currentSystemRoutes(): SystemRoutes {
  return current ?? new SystemRoutes(process.env, UNSTARTED_AT);
}

/**
 * Whether `path` is a health or readiness route.
 *
 * The one predicate the rest of the framework asks: the rate limiter
 * (ADR-0049) never counts a system path and CORS (ADR-0048) never decorates
 * one. A trailing slash and a query string are ignored, as the router does.
 */
export function isSystemPath(path: string | undefined): boolean {
  try {
    return currentSystemRoutes().pathOf((path ?? "").split("?")[0] ?? "") !== null;
  } catch {
    return false; // an invalid setting has already stopped the start
  }
}

/**
 * The application routes that claim an exact reserved path, as "METHOD /path".
 *
 * Any method: the system tier answers every method on its paths (405 for the
 * ones it refuses), so an application route there could never run. A
 * parameterised route is not a conflict; the exact system route wins.
 */
export function reservedConflicts(system: SystemRoutes, routes: Array<Pick<RouteDefinition, "method" | "pattern">>): string[] {
  return routes
    .filter((route) => system.paths.all.has(route.pattern.length > 1 ? rtrimSlashes(route.pattern) || "/" : route.pattern))
    .map((route) => `${route.method} ${route.pattern}`);
}

/** The configured liveness path (TINA4_HEALTH_PATH, default /__health). Throws when invalid. */
export function healthPath(): string {
  return resolveSystemPaths().health;
}

/** The configured readiness path (TINA4_READINESS_PATH, default /__ready). Throws when invalid. */
export function readinessPath(): string {
  return resolveSystemPaths().ready;
}

/** `{status, uptime, framework}`, plus `version` in debug only (ADR-0078). */
export function livenessBody(system: SystemRoutes, version: string): Record<string, unknown> {
  const body: Record<string, unknown> = { status: "ok", uptime: system.uptime(), framework: "tina4-nodejs" };
  if (isDebugMode()) body.version = version;
  return body;
}

/**
 * `{status, uptime, framework, checks}`, plus `version` in debug only, and the
 * status code.
 *
 * A draining instance is not ready, whatever its checks would say: from the
 * moment a graceful shutdown begins (ADR-0047) the orchestrator must stop
 * sending it traffic while in-flight requests finish. Its checks are not run,
 * so the answer is 503 with `checks: {}`. Liveness is untouched.
 */
export async function readinessBody(system: SystemRoutes, version: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const { ready, checks } = isShuttingDown()
    ? { ready: false, checks: {} }
    : await Readiness.run(system.timeoutSeconds);
  const body: Record<string, unknown> = {
    status: ready ? "ok" : "error",
    uptime: system.uptime(),
    framework: "tina4-nodejs",
    checks,
  };
  if (isDebugMode()) body.version = version;
  return { status: ready ? 200 : 503, body };
}

/**
 * Answer a system-route request and return true, or return false when the
 * path is not one.
 *
 * GET and HEAD carry `Cache-Control: no-store` and no validator: a cached or
 * revalidated probe answer is a healthy answer for the wrong moment. OPTIONS
 * answers 204 with Allow; anything else answers 405 and never falls through to
 * an application route.
 */
export async function answerSystemRoute(
  system: SystemRoutes,
  req: Tina4Request,
  res: Tina4Response,
  rawPath: string,
  version: string,
): Promise<boolean> {
  const path = system.pathOf(rawPath);
  if (path === null) return false;
  const method = (req.method ?? "GET").toUpperCase();
  res.header("Allow", SYSTEM_ROUTE_ALLOW);
  if (method === "OPTIONS") {
    res.send(null, 204);
    return true;
  }
  if (method !== "GET" && method !== "HEAD") {
    res.json({
      error: "Method Not Allowed",
      path,
      method,
      allow: SYSTEM_ROUTE_ALLOW.split(", "),
      statusCode: 405,
    }, 405);
    return true;
  }
  if (system.paths.healthPaths.has(path)) {
    res.json(livenessBody(system, version), 200);
  } else {
    const { status, body } = await readinessBody(system, version);
    res.json(body, status);
  }
  res.header("Cache-Control", "no-store");
  return true;
}
