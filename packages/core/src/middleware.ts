/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import type { Tina4Request, Tina4Response, Middleware } from "./types.js";
import { HTTP_OK, HTTP_FORBIDDEN } from "./constants.js";
import { validToken, getPayload, isIdentityPayload, validateApiKey, bearerFromHeader } from "./auth.js";
import { Log } from "./logger.js";
import { isTruthy } from "./dotenv.js";
import { CorsConfigError, readCorsConfig } from "./corsConfig.js";

export { CorsConfigError };
import { defaultRouter, type Router } from "./router.js";
import { isTrustedProxy } from "./trustedProxy.js";
import { currentCspNonce, resolveCspHeader } from "./csp.js";
import { CSRF_BINDING_CLAIM, CSRF_COOKIE_NAME, csrfCookieBindingHolds } from "./csrfCookie.js";
import { getFrond, getFrameworkFrond, wantsJson, negotiatedErrorBody, renderNegotiatedError, isAnswered } from "./response.js";

/**
 * Whether to emit a per-request log line (v3.13.14). TINA4_LOG_REQUESTS is
 * the explicit control (true/false); when unset, request logging follows
 * dev mode (on under TINA4_DEBUG, off in production). Same contract across
 * all four frameworks.
 */
function requestLoggingEnabled(): boolean {
  const val = process.env.TINA4_LOG_REQUESTS;
  if (val !== undefined && val !== "") return isTruthy(val);
  return isTruthy(process.env.TINA4_DEBUG);
}

export class MiddlewareChain {
  private middlewares: Middleware[] = [];

  use(fn: Middleware): void {
    this.middlewares.push(fn);
  }

  /**
   * Run the chain in REGISTRATION order — each middleware runs exactly once,
   * in the order it was attached via use(). The chain advances from ONE
   * source only: `next()`. (The old runner double-advanced — a for-loop index
   * AND next() both incremented — so every other middleware was silently
   * skipped. Fixed by driving the chain purely by next(), mirroring Python's
   * _make_mw_continuation Russian-doll continuation.)
   *
   * A middleware may stop the chain by:
   *   - not calling next() (it owns the response), or
   *   - ending the response (res.raw.writableEnded).
   * Returns true when the whole chain ran to completion (handler may proceed),
   * false when it was short-circuited.
   */
  async run(req: Tina4Request, res: Tina4Response): Promise<boolean> {
    const dispatch = async (i: number): Promise<void> => {
      if (i >= this.middlewares.length) return;
      let advanced = false;

      const next = (): void => {
        advanced = true;
      };

      await this.middlewares[i](req, res, next);

      // The middleware owns the response — stop the chain. A helper only
      // selects the response now (ADR-0050), so ask the builder, not the socket.
      if (isAnswered(res)) return;

      // next() was called → advance to the following middleware (exactly one
      // step). next() not called → the middleware short-circuited; stop here.
      if (advanced) {
        await dispatch(i + 1);
      }
    };

    await dispatch(0);

    // Completed (handler may proceed) iff no middleware answered the request.
    return !isAnswered(res);
  }
}

// ── Class-based middleware runner ────────────────────────────────
//
// Class-based middleware follows the beforeX / afterX naming convention:
// statics named before* run before the route handler (MiddlewareRunner.runBefore),
// statics named after* run once it is done (runAfter). Each hook receives
// (req, res); what it RETURNS is read by the BEFORE table (applyBeforeResult)
// or the AFTER table (applyAfterResult) below - ADR-0045.

/**
 * True when a middleware spec is a CLASS (the beforeX/afterX convention)
 * rather than a plain `(req, res, next)` middleware function.
 *
 * A class's `prototype` property is non-writable by the language spec
 * (ClassDefinitionEvaluation); an ordinary function's is writable, and an
 * arrow function, async function or bound function has no `prototype` at all.
 * That is a language-level distinction rather than a name or source-string
 * sniff, so a class named `cors` and a function named `Cors` both classify
 * correctly.
 */
export function isMiddlewareClass(spec: unknown): boolean {
  if (typeof spec !== "function") return false;
  const proto = Object.getOwnPropertyDescriptor(spec, "prototype");
  return proto !== undefined && proto.writable === false;
}

/**
 * The Tina4 response object — callable, and carrying the raw ServerResponse.
 * Structural, so a rebound response is recognised too.
 */
function isResponse(value: unknown): value is Tina4Response {
  return typeof value === "function"
    && typeof (value as Tina4Response).raw?.end === "function";
}

/**
 * The 403 a hook gets when it says no without saying what to send
 * (ERR-DEC-01/ERR-DEC-02). Routed through the SAME negotiated renderer
 * 404/500 use (server.ts's serveNotFound/renderDispatchError share the same
 * getFrond/getFrameworkFrond singletons via response.ts), so a middleware
 * refusal looks like every other error page - a user template if the app
 * ships one, the framework's errors/403.twig otherwise, negotiated JSON for
 * an API client - instead of the old bare `res.raw.statusCode = 403` with no
 * body at all.
 */
async function renderForbidden(req: Tina4Request, res: Tina4Response): Promise<void> {
  const requestId = Log.getRequestId() ?? "";

  if (wantsJson(req)) {
    res.json(negotiatedErrorBody(403, "Forbidden", requestId), HTTP_FORBIDDEN);
    return;
  }

  const data = { path: req.path ?? "", error_message: "Forbidden", request_id: requestId, status_code: 403 };
  let html: string | null = null;
  try {
    html = (await getFrond()).render("errors/403.twig", data);
  } catch {
    // fall through to the framework default
  }
  if (!html) {
    try {
      const fw = await getFrameworkFrond();
      html = fw ? fw.render("errors/403.twig", data) : null;
    } catch {
      html = null;
    }
  }

  if (html) {
    res.html(html, HTTP_FORBIDDEN);
    return;
  }

  res.json(negotiatedErrorBody(403, "Forbidden", requestId), HTTP_FORBIDDEN);
}

/** A middleware hook returned a value outside its result table (ADR-0045). */
export class MiddlewareProtocolError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "MiddlewareProtocolError";
  }
}

/** The framework's own [req, res] pair - the only pair the before table accepts. */
function isOwnPair(result: unknown, req: Tina4Request, res: Tina4Response): boolean {
  return Array.isArray(result) && result.length === 2 && result[0] === req && result[1] === res;
}

/** Name a returned value's type for the protocol-error log line. */
function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "Array";
  if (typeof value === "object") return (value as object).constructor?.name ?? "object";
  return typeof value;
}

/** Log a hook return outside its table and answer the negotiated 500. */
async function protocolError(
  res: Tina4Response,
  mwClass: any,
  methodName: string,
  result: unknown,
  req: Tina4Request,
): Promise<Tina4Response> {
  const before = methodName.startsWith("before");
  const allowed = before ? "a Response, false, undefined or the [req, res] pair" : "a Response or undefined";
  const error = new MiddlewareProtocolError(
    `returned ${typeName(result)}; a ${before ? "before" : "after"} hook returns ${allowed} (ADR-0045)`,
  );
  return middleware500(res, mwClass, methodName, error, req);
}

/**
 * The BEFORE table (ADR-0045, amended 2026-12-08), for every beforeX hook at
 * every scope (global, pre-match and per-route):
 *
 *   a Response object     answer with it and stop, at ANY status (the only
 *                         row that can express a 302 redirect)
 *   false                 stop; a still default and still unwritten response
 *                         becomes the NEGOTIATED 403 (renderForbidden)
 *   undefined / null      continue
 *   [req, res]            continue. It does NOT rebind: hooks mutate the
 *   (the framework's own) framework request and response in place
 *   anything else         protocol error: logged, clean 500, stop
 *
 * After undefined/null or the pair, a response at 400 or more stops the chain
 * as it stands (a documented fail-closed rule), and so does a response the hook
 * already answered.
 *
 * Returns [res, stop].
 */
async function applyBeforeResult(
  result: unknown,
  req: Tina4Request,
  res: Tina4Response,
  mwClass: any,
  methodName: string,
): Promise<[Tina4Response, boolean]> {
  if (isResponse(result)) return [result, true];
  if (result === false) {
    if (!isAnswered(res) && res.raw.statusCode === HTTP_OK) {
      await renderForbidden(req, res);
    }
    return [res, true];
  }
  if (result === undefined || result === null || isOwnPair(result, req, res)) {
    return [res, res.raw.statusCode >= 400 || isAnswered(res)];
  }
  return [await protocolError(res, mwClass, methodName, result, req), true];
}

/**
 * The AFTER table (ADR-0045), for every afterX hook:
 *
 *   a Response object   replaces the current response
 *   undefined / null    keeps it
 *   [req, res]          keeps it, and logs a warning once per hook. It is what
 *   (the framework's    every after hook was told to return before 3.13.171 and
 *   own)                says the same as undefined (amended 2026-12-18)
 *   anything else       protocol error: logged, clean 500 (false included)
 *
 * Never stops the after pass: an after hook cannot cancel cleanup owed to the
 * other layers, and there is no status rule.
 */
async function applyAfterResult(
  result: unknown,
  req: Tina4Request,
  res: Tina4Response,
  mwClass: any,
  methodName: string,
): Promise<Tina4Response> {
  if (isResponse(result)) return result;
  if (result === undefined || result === null) return res;
  if (isOwnPair(result, req, res)) {
    warnPair(mwClass, methodName);
    return res;
  }
  return protocolError(res, mwClass, methodName, result, req);
}

const pairWarned = new WeakMap<object, Set<string>>();

/** Log the older after-hook return form, once per hook per process. */
function warnPair(mwClass: any, methodName: string): void {
  const seen = pairWarned.get(mwClass) ?? new Set<string>();
  if (seen.has(methodName)) return;
  pairWarned.set(mwClass, seen.add(methodName));
  Log.warning(
    `Middleware ${middlewareName(mwClass)}.${methodName} returned the request/response pair; the response was kept. `
    + "An after hook returns undefined, or a Response to replace it (ADR-0045).",
  );
}

/** The name a middleware goes by in a log line or an error. */
function middlewareName(mwClass: any): string {
  return mwClass?.name || mwClass?.constructor?.name || "Middleware";
}

/** A registered middleware has no hook, so it would never run (ADR-0123). Stops the start. */
export class MiddlewareConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MiddlewareConfigError";
  }
}

/** The error for a class nothing would ever call, naming what it does have. */
function hooklessError(mwClass: any, where = ""): MiddlewareConfigError {
  const found = Object.getOwnPropertyNames(mwClass)
    .filter((name) => name !== "prototype" && typeof mwClass[name] === "function")
    .slice(0, 5);
  return new MiddlewareConfigError(
    `Middleware ${middlewareName(mwClass)}${where ? ` (${where})` : ""} has no static before* or after* hook, so it `
    + "would never run and would guard nothing. Name a hook such as beforeCheck"
    + (found.length > 0 ? `; its static methods are: ${found.join(", ")}.` : "."),
  );
}

/**
 * Produce the deterministic clean 500 for a throwing class-based middleware
 * (M2): LOG via Log.error (class + method + error type + message — never
 * silent) then return a 500 with the exact JSON body shape shared across all
 * four frameworks. The worker never crashes and no unhandled exception leaks.
 *
 * The counterpart is Python's `Middleware.middleware_500`
 * (tina4_python/core/middleware.py), called from its own run_before/run_after.
 * This used to cite `_middleware_500`, which is not a symbol in tina4-python at
 * all — that name belonged to its dispatcher, back when its orchestrator had no
 * exception handling to mirror.
 */
async function middleware500(
  res: Tina4Response,
  mwClass: any,
  methodName: string,
  error: unknown,
  req?: Tina4Request,
): Promise<Tina4Response> {
  const clsName = mwClass?.name ?? mwClass?.constructor?.name ?? "Middleware";
  const err = error as { name?: string; message?: string };
  const type = err?.name ?? (error as object)?.constructor?.name ?? "Error";
  const message = err?.message ?? String(error);
  try {
    Log.error(`Middleware ${clsName}.${methodName} raised ${type}: ${message}`);
  } catch {
    /* never let a broken logger swallow the 500 */
  }
  // ERR-DEC-02 (#342): answer through the SAME negotiation every other framework
  // error uses — errors/500.twig for a browser, the JSON envelope
  // {error, code, message, status, request_id} for an API client. The real
  // exception stays in the log, never in the body (CWE-209). It used to write an
  // unconditional {error:"Internal Server Error",status:500}. `req` is optional
  // only for backward safety; the runner always passes it, and with a raw
  // response available we negotiate.
  if (req && res?.raw && typeof res.raw.writeHead === "function" && !res.raw.headersSent) {
    await renderNegotiatedError(req, res, 500, "Internal Server Error");
    return res;
  }
  // Fallback (no request / no raw response): the bare JSON body, as before.
  if (typeof (res as any).json === "function") {
    (res as any).json({ error: "Internal Server Error", status: 500 }, 500);
  } else if (typeof (res as any) === "function") {
    (res as any)({ error: "Internal Server Error", status: 500 }, 500);
  } else if (typeof (res as any).status === "function") {
    (res as any).status(500);
  }
  return res;
}

export class MiddlewareRunner {
  /** Globally registered middleware classes (parity with PHP/Ruby/Python orchestrators). */
  private static globalMiddleware: any[] = [];

  /**
   * Register a middleware class to run on every request.
   * Mirrors Tina4\Middleware::use (PHP), Tina4::Middleware.use (Ruby),
   * and Middleware.use (Python).
   */
  static use(cls: any): void {
    if (!MiddlewareRunner.globalMiddleware.includes(cls)) {
      MiddlewareRunner.globalMiddleware.push(cls);
    }
  }

  /** Whether the runner finds any beforeX / afterX hook on the class. */
  static hasHooks(cls: any): boolean {
    return MiddlewareRunner.methodNames(cls, "before").length > 0
      || MiddlewareRunner.methodNames(cls, "after").length > 0;
  }

  /**
   * Refuse a middleware class that would never run, at start (ADR-0123).
   *
   * A guard whose hook is misnamed, or not `static`, is never called, so the
   * route it was attached to was served to everybody. Covers the global
   * middleware and every route's own classes. Throws MiddlewareConfigError.
   */
  static assertHooks(
    globals: any[],
    routes: Array<{ method: string; pattern: string; middlewares?: unknown[] }>,
  ): void {
    for (const cls of globals) {
      if (!MiddlewareRunner.hasHooks(cls)) throw hooklessError(cls, "global");
    }
    for (const route of routes) {
      for (const spec of route.middlewares ?? []) {
        if (isMiddlewareClass(spec) && !MiddlewareRunner.hasHooks(spec)) {
          throw hooklessError(spec, `${route.method} ${route.pattern}`);
        }
      }
    }
  }

  /**
   * Global middleware that runs BEFORE route matching.
   *
   * A middleware opts in with `static preMatch = true`. Everything else stays
   * where it has always run - after matching - so this is additive and no
   * existing middleware changes behaviour.
   *
   * The two groups need opposite things. CORS must run before matching so its
   * headers survive a short-circuited 401/403; a browser shown a 401 without
   * them reports a CORS error and the real status never reaches the developer.
   * CSRF must run AFTER, because it reads the matched route's metadata to
   * honour a route marked noAuth - PHP shipped exactly that bypass as dead
   * code once, because the metadata was not assigned yet.
   *
   * NOT named `beforeMatch` - hook discovery treats every `before*` static as
   * a middleware hook and would call the flag itself with (req, res).
   */
  static partitionByMatchPhase(all: any[]): { pre: any[]; post: any[] } {
    const pre: any[] = [];
    const post: any[] = [];
    for (const m of all) {
      if (m && m.preMatch === true) pre.push(m);
      else post.push(m);
    }
    return { pre, post };
  }

  /** Return the list of globally registered middleware classes. */
  static getGlobal(): any[] {
    return [...MiddlewareRunner.globalMiddleware];
  }

  /** Clear all globally registered middleware (primarily for tests). */
  static reset(): void {
    MiddlewareRunner.globalMiddleware = [];
  }

  /**
   * Discover the before-prefixed / after-prefixed hook names on a middleware
   * class, INHERITED HOOKS INCLUDED, base class first (M1).
   *
   * `Object.getOwnPropertyNames` returns a class's OWN statics only, in
   * source-declaration order. On its own that silently DROPPED every hook a
   * subclass inherited: for `class Sub extends Base` with `static beforeBase`
   * on the base, discovery returned only ["beforeSub"] even though
   * `Sub.beforeBase` is a live function — so a shared base middleware simply
   * never ran, with no error. Python returns ['before_base','before_sub'] and
   * Ruby [:before_base,:before_sub]; Node was the only one of the four that
   * lost hooks.
   *
   * So walk the prototype chain (the STATIC side: Sub -> Base -> ...) and emit
   * base-class hooks BEFORE the subclass's own, de-duping an override to its
   * first (base) position. That is exactly Python's `_discover_methods`
   * walking `reversed(__mro__)` over each `__dict__`, and Ruby's
   * `discover_methods` walking `ancestors.reverse_each`.
   *
   * Within one class the order is still source-declaration order — we
   * deliberately do NOT sort(), so hooks run in the order they were written
   * (parity with Python walking __dict__, PHP get_class_methods, Ruby
   * instance_methods(false)). Cross-class order is the natural iteration of
   * the registered classes = REGISTRATION order.
   *
   * The chain walk stops at Function.prototype / Object.prototype, so the
   * built-in members are never scanned. A plain object registered as
   * middleware still works: its own keys are level 0.
   */
  private static methodNames(cls: any, prefix: string): string[] {
    const levels: string[][] = [];
    for (
      let level: any = cls;
      level && level !== Function.prototype && level !== Object.prototype;
      level = Object.getPrototypeOf(level)
    ) {
      levels.push(
        Object.getOwnPropertyNames(level).filter(
          (name) => name.startsWith(prefix) && typeof cls[name] === "function",
        ),
      );
    }

    const seen = new Set<string>();
    const names: string[] = [];
    // Reverse the levels: base class first, then each derived class.
    for (let i = levels.length - 1; i >= 0; i--) {
      for (const name of levels[i]) {
        if (seen.has(name)) continue;
        seen.add(name);
        names.push(name);
      }
    }
    return names;
  }

  /**
   * Execute every beforeX static method found on the supplied classes.
   *
   * ORDER (M1): cross-class = REGISTRATION order (the order classes were
   * attached via Router.use / MiddlewareRunner.use); within a class =
   * DEFINITION order (source order, never alphabetical). before_* run before
   * the handler.
   *
   * THROW (M2): each before* call is wrapped — a throwing middleware is
   * LOGGED and produces a deterministic clean 500 (it never crashes the
   * worker / leaks an unhandled exception), and the chain short-circuits
   * (skip = true, handler skipped).
   *
   * Short-circuits (skip = true, handler skipped) per the BEFORE table in
   * `applyBeforeResult`, which includes the fail-closed 400+ rule.
   *
   * ASYNC — each hook is awaited so middleware can perform async work (e.g.
   * the distributed responseCache before-hook awaiting `backend.get`). Awaiting
   * a synchronous hook that returns an array is harmless (the array resolves
   * immediately), so existing sync hooks keep working unchanged.
   *
   * RETURN VALUE — the BEFORE table in `applyBeforeResult` (ADR-0045). A
   * returned Response object is the PRIMARY short-circuit; `false` is a deny;
   * anything outside the table is a logged clean 500.
   *
   * Returns [req, res, shouldContinue].
   */
  static async runBefore(
    classes: any[],
    req: Tina4Request,
    res: Tina4Response,
  ): Promise<[Tina4Request, Tina4Response, boolean]> {
    for (const cls of classes) {
      if (!MiddlewareRunner.hasHooks(cls)) {
        // The start refuses one of these (ADR-0123). One that arrived later, or
        // through an entry point without a start, must not open the route.
        res = await middleware500(res, cls, "before*", hooklessError(cls), req);
        return [req, res, false];
      }
      for (const method of MiddlewareRunner.methodNames(cls, "before")) {
        let result: unknown;
        try {
          result = await cls[method](req, res);
        } catch (error) {
          // Throw → logged clean 500, skip the handler (deterministic).
          res = await middleware500(res, cls, method, error, req);
          return [req, res, false];
        }
        const [nextRes, stop] = await applyBeforeResult(result, req, res, cls, method);
        res = nextRes;
        if (stop) return [req, res, false];
      }
    }
    return [req, res, true];
  }

  /**
   * Execute every afterX static method found on the supplied classes.
   *
   * ORDER (M1): cross-class = REGISTRATION order; within a class = DEFINITION
   * order. after_* run after the handler.
   *
   * THROW (M2): each after* call is wrapped — a throwing after middleware is
   * LOGGED and produces a clean 500, then the remaining after* STILL run
   * (they may add headers / logging). No unhandled exception leaks.
   *
   * AFTER-ON-4xx RULE (M2): after_* ALWAYS run, even when a before_*
   * short-circuited with status >= 400 and the handler was skipped — so they
   * can still add headers / logging. The dispatcher calls runAfter
   * unconditionally after the before/handler block (see server.ts).
   *
   * ASYNC — each hook is awaited (e.g. the responseCache after-hook awaiting
   * `backend.set`). Awaiting a synchronous hook is harmless, so existing sync
   * after-hooks keep working unchanged.
   *
   * RETURN VALUE — the AFTER table in `applyAfterResult` (ADR-0045): a
   * Response replaces the current one, undefined keeps it, so does the
   * framework's own pair (with a logged warning), anything else is a logged
   * clean 500. No return value ends the after pass, and neither does a
   * THROW: it is logged, becomes a clean 500, and the remaining hooks run.
   */
  static async runAfter(
    classes: any[],
    req: Tina4Request,
    res: Tina4Response,
  ): Promise<[Tina4Request, Tina4Response]> {
    for (const cls of classes) {
      for (const method of MiddlewareRunner.methodNames(cls, "after")) {
        let result: unknown;
        try {
          result = await cls[method](req, res);
        } catch (error) {
          // Throw → logged clean 500, but remaining after* STILL run.
          res = await middleware500(res, cls, method, error, req);
          continue;
        }
        res = await applyAfterResult(result, req, res, cls, method);
      }
    }
    return [req, res];
  }
}

// ── Built-in class-based middleware ─────────────────────────────

/** Configuration for the CORS middleware */
export interface CorsConfig {
  /** Allowed origins. Default: NONE (deny) — or TINA4_CORS_ORIGINS env, comma-separated. "*" allows any. */
  origins?: string | string[];
  /** Allowed methods. Default: standard REST methods (or TINA4_CORS_METHODS env) */
  methods?: string | string[];
  /** Allowed headers. Default: Content-Type, Authorization (or TINA4_CORS_HEADERS env) */
  headers?: string | string[];
  /** Access-Control-Max-Age in seconds. Default: 86400 (or TINA4_CORS_MAX_AGE env) */
  maxAge?: number;
  /** Send Access-Control-Allow-Credentials. Default: false (or TINA4_CORS_CREDENTIALS env). Never sent with a wildcard origin. */
  credentials?: boolean;
  /** Access-Control-Expose-Headers on an allowed actual response. Default: X-Request-ID (or TINA4_CORS_EXPOSE_HEADERS env). */
  exposeHeaders?: string | string[];
}

/**
 * Read and validate the six TINA4_CORS_* settings into one policy (ADR-0048).
 * Throws CorsConfigError naming the setting when a value cannot work, '*' with
 * credentials included. See corsConfig.ts for the rules.
 */
export function resolveCorsPolicy(env: NodeJS.ProcessEnv = process.env): CorsPolicy {
  return new CorsPolicy(readCorsConfig(env));
}

/** The policy startServer() resolved; undefined before a server starts. */
let serverCorsPolicy: CorsPolicy | undefined;

/**
 * Resolve the server's one CORS policy (startServer, after .env is loaded).
 * Every request - the built-in cors() stage and an explicitly registered
 * CorsMiddleware - uses it; nothing reads the environment for CORS afterwards.
 */
export function loadCorsPolicy(): CorsPolicy {
  serverCorsPolicy = resolveCorsPolicy();
  return serverCorsPolicy;
}

/** The server's policy, or - before any start - one resolved from the environment now. */
export function currentCorsPolicy(): CorsPolicy {
  return serverCorsPolicy ?? resolveCorsPolicy();
}

/** The reasons a CORS warning can be raised for - the ONLY keys the ledger holds. */
type CorsWarningReason = "unconfigured" | "denied" | "wildcard-credentials";

/**
 * Warn-once ledger, keyed by REASON only (ADR-0048: denial diagnostics are
 * bounded - no per-origin ledger, no per-origin warning). The Origin header is
 * attacker-chosen, so keying by it grew this Set and the log by one entry per
 * distinct value, forever. It now holds at most one entry per reason, and the
 * origin value is never retained; a message may still NAME the origin that
 * first triggered its reason in this process.
 */
const corsWarned = new Set<CorsWarningReason>();

/** Reset the CORS warn-once ledger. Test seam. */
export function resetCorsWarnings(): void {
  corsWarned.clear();
}

/** The reasons warned about so far in this process (bounded by construction). */
export function corsWarningReasons(): string[] {
  return [...corsWarned];
}

function corsWarnOnce(reason: CorsWarningReason, message: string): void {
  if (corsWarned.has(reason)) return;
  corsWarned.add(reason);
  Log.warning(message);
}

/**
 * The resolved CORS policy — ONE implementation of the rules.
 *
 * Both the function middleware `cors()` and the class middleware
 * `CorsMiddleware` build one of these and apply what it returns. They used to
 * be two independent implementations that had already drifted: `cors()` never
 * read TINA4_CORS_CREDENTIALS at all, so the DEFAULT always-on pipeline
 * silently ignored a documented env var (measured 2026-07-31). One feature,
 * one code path.
 *
 * DENY BY DEFAULT (ADR-0018). With no origins configured, NO
 * Access-Control-Allow-Origin is emitted and the browser's own CORS check
 * blocks the cross-origin request. "*" still works, it just has to be asked for.
 *
 * CREDENTIALS AND THE WILDCARD ARE MUTUALLY EXCLUSIVE. The Fetch Standard's
 * CORS check treats "*" as a literal (not a wildcard) once the request's
 * credentials mode is "include", so ACAO: * with
 * Access-Control-Allow-Credentials: true is rejected by every browser. The
 * server's policy (resolveCorsPolicy) refuses the pair at startup (ADR-0048).
 *
 * VARY: ORIGIN whenever the ACAO value is COMPUTED from the request's Origin,
 * i.e. whenever an allow-list is configured — on a MISS as well as a match.
 * RFC 9110 s12.5.5: a Vary field name list tells cache recipients they "MUST
 * NOT use this response to satisfy a later request unless the later request
 * has the same values for the listed header fields as the original request".
 * The miss case matters most: without it a shared cache can store the no-ACAO
 * response for origin B and serve it to origin A. A constant "*" genuinely
 * does not vary and gets no Vary, which would only fragment a CDN's cache.
 *
 * Access-Control-Allow-Methods / -Allow-Headers are static configured lists
 * here, never derived from the request's Access-Control-Request-* headers, so
 * those field names do NOT belong in Vary.
 */
export class CorsPolicy {
  readonly allowedOrigins: string[];
  readonly allowedMethods: string;
  readonly allowedHeaders: string;
  readonly maxAge: number;
  readonly credentials: boolean;
  readonly exposeHeaders: string;
  /** Access-Control-Expose-Headers for an actual response, or nothing. */
  private readonly exposeOut: Record<string, string>;

  constructor(config?: CorsConfig) {
    // Default is EMPTY, not "*" — deny by default (ADR-0018).
    const originsRaw = config?.origins ?? process.env.TINA4_CORS_ORIGINS ?? "";
    const list = Array.isArray(originsRaw) ? originsRaw : originsRaw.split(",");
    this.allowedOrigins = list.map((o) => o.trim()).filter((o) => o !== "");

    const methodsRaw = config?.methods
      ?? process.env.TINA4_CORS_METHODS
      ?? "GET, POST, PUT, DELETE, PATCH, OPTIONS";
    this.allowedMethods = Array.isArray(methodsRaw) ? methodsRaw.join(", ") : methodsRaw;

    const headersRaw = config?.headers
      ?? process.env.TINA4_CORS_HEADERS
      ?? "Content-Type,Authorization,X-Request-ID";
    this.allowedHeaders = Array.isArray(headersRaw) ? headersRaw.join(", ") : headersRaw;

    this.maxAge = config?.maxAge
      ?? (process.env.TINA4_CORS_MAX_AGE ? parseInt(process.env.TINA4_CORS_MAX_AGE, 10) : 86400);

    this.credentials = config?.credentials
      ?? ["true", "1", "yes"].includes((process.env.TINA4_CORS_CREDENTIALS ?? "false").toLowerCase());

    const exposeRaw = config?.exposeHeaders ?? process.env.TINA4_CORS_EXPOSE_HEADERS ?? "X-Request-ID";
    this.exposeHeaders = (Array.isArray(exposeRaw) ? exposeRaw : exposeRaw.split(","))
      .map((h) => h.trim()).filter((h) => h !== "").join(", ");
    this.exposeOut = this.exposeHeaders === "" ? {} : { "Access-Control-Expose-Headers": this.exposeHeaders };
  }

  /** Whether an operator has actually declared a CORS policy. */
  isConfigured(): boolean {
    return this.allowedOrigins.length > 0;
  }

  /** The origin to send in Access-Control-Allow-Origin, or undefined for none. */
  resolveOrigin(requestOrigin: string): string | undefined {
    if (this.allowedOrigins.length === 0) return undefined;
    if (this.allowedOrigins.includes("*")) return "*";
    if (requestOrigin && this.allowedOrigins.includes(requestOrigin)) return requestOrigin;
    return undefined;
  }

  /**
   * The CORS headers for a request origin. `isPreflight` adds Max-Age, which
   * the Fetch Standard only defines for a preflight response.
   *
   * `sameOrigin` (see isSameOriginRequest) marks a request whose Origin is the
   * request's OWN origin. Browsers send Origin on every same-origin POST/PUT/
   * PATCH/DELETE, and such a request needs no CORS headers at all, so it is not
   * a CORS event: it is never warned about (tina4-python#139). It is handled by
   * the configured policy exactly like any other request - the flag silences a
   * warning and never grants anything, so a spoofed Host gains nothing.
   *
   * A warning never advises '*': it names the one origin the operator could add.
   */
  headersFor(requestOrigin: string, isPreflight: boolean, sameOrigin = false): Record<string, string> {
    if (this.allowedOrigins.length === 0) {
      if (requestOrigin && !sameOrigin) {
        corsWarnOnce("unconfigured",
          `CORS: cross-origin request from ${requestOrigin} got no CORS headers — no policy is `
          + "configured, so the browser will block the response. If this origin should be allowed, "
          + `set TINA4_CORS_ORIGINS=${requestOrigin}. (Logged once per process; later origins `
          + "are not logged.)");
      }
      return {};
    }

    const out: Record<string, string> = {};
    if (!this.allowedOrigins.includes("*")) {
      out["Vary"] = "Origin";
    }

    const origin = this.resolveOrigin(requestOrigin);
    if (origin === undefined) {
      if (requestOrigin && !sameOrigin) {
        corsWarnOnce("denied",
          `CORS: origin ${requestOrigin} is not in TINA4_CORS_ORIGINS `
          + `(${this.allowedOrigins.join(",")}) — the browser will block this response. `
          + `If this origin should be allowed, add ${requestOrigin} to TINA4_CORS_ORIGINS. `
          + "(Logged once per process; later denied origins are not logged.)");
      }
      return out;
    }

    out["Access-Control-Allow-Origin"] = origin;
    out["Access-Control-Allow-Methods"] = this.allowedMethods;
    out["Access-Control-Allow-Headers"] = this.allowedHeaders;
    // Max-Age belongs to a preflight; what browser code may read belongs to
    // the ACTUAL response (ADR-0048).
    if (isPreflight) out["Access-Control-Max-Age"] = String(this.maxAge);
    else Object.assign(out, this.exposeOut);

    if (this.credentials) {
      if (origin === "*") {
        corsWarnOnce("wildcard-credentials",
          "CORS: TINA4_CORS_CREDENTIALS is true but TINA4_CORS_ORIGINS is '*'. The Fetch Standard "
          + "forbids Access-Control-Allow-Origin: * with credentials, so credentials are NOT being "
          + "sent. Credentialed CORS requires an explicit origin list, e.g. "
          + "TINA4_CORS_ORIGINS=https://app.example.com.");
      } else {
        out["Access-Control-Allow-Credentials"] = "true";
      }
    }
    return out;
  }
}

/** Fold a Vary field name into whatever Vary the response already carries. */
function applyCorsHeaders(res: Tina4Response, headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) {
    if (name === "Vary") {
      const current = String((res as { raw?: { getHeader?(n: string): unknown } }).raw?.getHeader?.("Vary") ?? "");
      const parts = current.split(",").map((p) => p.trim()).filter((p) => p !== "");
      if (!parts.some((p) => p.toLowerCase() === value.toLowerCase())) parts.push(value);
      res.header(name, parts.join(", "));
      continue;
    }
    res.header(name, value);
  }
}

/**
 * Is the request SAME-origin: does its Origin equal the request's own origin?
 *
 * The own origin is the request's scheme (first hop of X-Forwarded-Proto, else
 * the native TLS socket) and host (first hop of X-Forwarded-Host, else Host).
 * Both sides go through the WHATWG URL parser, so scheme and host compare
 * case-insensitively and http:80 / https:443 equal the port-less form. An
 * unparseable Origin (including the opaque "null") is never same-origin.
 *
 * The forwarded headers count only when the peer is a proxy listed in
 * TINA4_TRUSTED_PROXIES, the same rule request.ts applies to the URL; from any
 * other sender the socket's scheme and the Host header decide.
 */
export function isSameOriginRequest(req: {
  headers: Record<string, string | string[] | undefined>;
  socket?: unknown;
}): boolean {
  const first = (value: string | string[] | undefined): string | undefined =>
    (Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim() || undefined;
  const origin = first(req.headers.origin);
  const socket = req.socket as { encrypted?: boolean; remoteAddress?: string } | undefined;
  const trusted = isTrustedProxy(socket?.remoteAddress ?? "");
  const host = (trusted ? first(req.headers["x-forwarded-host"]) : undefined) ?? first(req.headers.host);
  if (!origin || !host) return false;
  const encrypted = Boolean(socket?.encrypted);
  const forwardedProto = trusted ? first(req.headers["x-forwarded-proto"]) : undefined;
  const scheme = (forwardedProto ?? (encrypted ? "https" : "http")).toLowerCase();
  try {
    const own = new URL(`${scheme}://${host}`).origin;
    const claimed = new URL(origin).origin;
    return claimed !== "null" && claimed === own;
  } catch {
    return false;
  }
}

/**
 * Is this a REAL CORS preflight (as opposed to a bare protocol-introspection
 * OPTIONS)? A preflight carries an Origin — browsers always send one. A bare
 * OPTIONS does not, and belongs to the RFC 9110 s9.3.7 handler in dispatch.
 */
function isCorsPreflight(method: string | undefined, requestOrigin: string): boolean {
  return method === "OPTIONS" && requestOrigin !== "";
}

/**
 * The CORS headers a refusal answered before the middleware chain still owes
 * an allowed Origin (ADR-0049: a 429 carries them), without answering anything.
 */
export function applyCorsForRefusal(req: Tina4Request, res: Tina4Response): void {
  // node:http already refuses CR/LF in a header; stripping them again keeps the
  // origin a CORS warning may quote on one log line.
  const requestOrigin = String(req.headers.origin ?? "").replace(/[\r\n]/g, "");
  applyCorsHeaders(res, new CorsPolicy().headersFor(requestOrigin, false, isSameOriginRequest(req)));
}

/** The Allow header for a path, from the LIVE router. */
function allowHeaderForUrl(url: string | undefined): string {
  const pathname = new URL(url ?? "/", "http://localhost").pathname;
  // startServer builds its own Router and publishes it on globalThis;
  // defaultRouter is the module-level instance used by the standalone
  // get()/post() helpers. A file-routed app registers nothing in the latter,
  // so reading it alone returned an empty method set and stamped Allow: "".
  const liveRouter = (globalThis as { __tina4_router?: Router }).__tina4_router ?? defaultRouter;
  return liveRouter.methodsAllowedForPath(pathname).join(", ");
}

/**
 * Built-in CORS middleware (function form).
 *
 * A thin adapter over CorsPolicy — see that class for the rules and the
 * standards behind them. Reads configuration from env vars when not provided:
 *   TINA4_CORS_ORIGINS — comma-separated list of allowed origins, or "*"
 *   TINA4_CORS_METHODS — comma-separated list of allowed methods
 *   TINA4_CORS_HEADERS — comma-separated list of allowed headers
 *   TINA4_CORS_MAX_AGE — preflight cache duration in seconds
 *   TINA4_CORS_CREDENTIALS — send Access-Control-Allow-Credentials
 *
 * A real preflight is answered 204. The status is the same whether the origin
 * was allowed or denied — the browser does the blocking.
 */
export function cors(config?: CorsConfig): Middleware {
  // No config: the server's one validated policy (ADR-0048).
  const policy = config ? new CorsPolicy(config) : currentCorsPolicy();

  return (req, res, next) => {
    const requestOrigin = req.headers.origin ?? "";
    const preflight = isCorsPreflight(req.method, requestOrigin);

    applyCorsHeaders(res as Tina4Response,
      policy.headersFor(requestOrigin, preflight, isSameOriginRequest(req as Tina4Request)));

    if (preflight) {
      // Carry the resource's REAL method set as Allow (RFC 9110 s9.3.7): a
      // preflight IS an OPTIONS response, so it answers the same question a
      // bare OPTIONS does, on top of the CORS policy headers. This is
      // CONFORMANCE, not a deviation — Django's View.options() and Express's
      // router already emit Allow; the add-on CORS libraries lose it only
      // because they short-circuit ahead of the framework. See ADR-0013.
      //
      // Allow and Access-Control-Allow-Methods are NOT interchangeable: Allow
      // is what the resource supports, ACAM is what the CORS policy permits
      // cross-origin. A policy allowing DELETE on a GET-only route still 405s.
      res.header("Allow", allowHeaderForUrl(req.url));
      res(null, 204);
      return;
    }

    next();
  };
}

/**
 * Class-based CORS middleware using the before/after convention.
 *
 * The same CorsPolicy as `cors()` — one implementation, one set of semantics.
 *
 * Usage:
 *   Router.use(CorsMiddleware);
 */
export class CorsMiddleware {
  static beforeCors(req: Tina4Request, res: Tina4Response): [Tina4Request, Tina4Response] {
    const requestOrigin = req.headers.origin ?? "";
    const preflight = isCorsPreflight(req.method, requestOrigin);

    applyCorsHeaders(res, currentCorsPolicy().headersFor(requestOrigin, preflight, isSameOriginRequest(req)));

    if (preflight) {
      res.header("Allow", allowHeaderForUrl(req.url));
      res(null, 204);
    }

    return [req, res];
  }

  /**
   * Check if a request is an OPTIONS preflight.
   *
   * NOTE: returns true for ANY OPTIONS, with no Origin check, so the name
   * overstates what it tests. The real short-circuit uses isCorsPreflight().
   * Kept because existing tests pin this meaning.
   */
  static isPreflight(method: string): boolean {
    return method?.toUpperCase() === "OPTIONS";
  }
}

/**
 * Class-based request logger middleware using the before/after convention.
 * `beforeLog` stamps the request start time.
 * `afterLog` prints the coloured status line.
 *
 * Usage:
 *   Router.use(RequestLogger);
 */
export class RequestLogger {
  static beforeLog(req: Tina4Request, res: Tina4Response): [Tina4Request, Tina4Response] {
    (req as any).startTime = Date.now();
    return [req, res];
  }

  /** Prints the status line and returns nothing: an after hook that keeps the response returns undefined (ADR-0045). */
  static afterLog(req: Tina4Request, res: Tina4Response): void {
    const duration = Date.now() - ((req as any).startTime ?? Date.now());
    const status = res.raw.statusCode;
    const method = req.method ?? "?";
    // The path is percent-decoded, so %0A in a URL arrives as a line break: written
    // as it is, a request could add a line of its own to the log. Log escapes it.
    const path = logPath(req).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const color = status >= 400 ? "\x1b[31m" : status >= 300 ? "\x1b[33m" : "\x1b[32m";
    console.log(`  ${color}${status}\x1b[0m ${method} ${path} \x1b[90m${duration}ms\x1b[0m`);
  }
}

/**
 * Class-based security headers middleware using the before/after convention.
 * Auto-injects security headers on every response.
 *
 * Configuration via env vars:
 *   TINA4_FRAME_OPTIONS       — X-Frame-Options (default: "SAMEORIGIN")
 *   TINA4_HSTS                — Strict-Transport-Security max-age value
 *                                (default: "" = off; set to "31536000" to enable)
 *   TINA4_CSP                 — Content-Security-Policy (default: "default-src 'self'")
 *   TINA4_REFERRER_POLICY     — Referrer-Policy (default: "strict-origin-when-cross-origin")
 *   TINA4_PERMISSIONS_POLICY  — Permissions-Policy (default: "camera=(), microphone=(), geolocation=()")
 *   TINA4_COOP                — Cross-Origin-Opener-Policy (default: "same-origin-allow-popups")
 *   TINA4_COEP                — Cross-Origin-Embedder-Policy (default: unset = no header;
 *                                require-corp | credentialless | unsafe-none)
 *
 * Usage:
 *   Router.use(SecurityHeadersMiddleware);
 */
export class SecurityHeadersMiddleware {
  /**
   * Run BEFORE route matching (ADR-0012), so EVERY response gets the headers,
   * not only a matched route's. Static files, the SPA index.html at "/",
   * template pages, 404s and 405s are all answered by the not-found fallback
   * chain, which only the pre-match pass reaches. As a post-match middleware
   * this left an SPA's front door with no CSP and frameable (tina4-python#137).
   * The headers read no route metadata, so nothing is lost by running early.
   */
  static preMatch = true;


  /**
   * The canonical security header set (SECHDR-DEC-01) with its environment
   * overrides, WITHOUT Strict-Transport-Security, which depends on the
   * request's scheme. Also what a transport rejection carries (ADR-0068
   * section 4), written before the scheme is known.
   *
   * Content-Security-Policy always carries a per-response nonce in style-src
   * AND script-src (ADR-0088), read from the request async-context (minted on
   * first access), so the framework's own inline content runs under the strict
   * default without 'unsafe-inline'. The nonce is random per response, so a
   * caller comparing this header must assert its STRUCTURE, never a byte string.
   */
  static canonicalHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "X-Frame-Options": process.env.TINA4_FRAME_OPTIONS ?? "SAMEORIGIN",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": resolveCspHeader(currentCspNonce()),
      "Referrer-Policy": process.env.TINA4_REFERRER_POLICY ?? "strict-origin-when-cross-origin",
      "X-XSS-Protection": "0",
      "Permissions-Policy": process.env.TINA4_PERMISSIONS_POLICY ?? "camera=(), microphone=(), geolocation=()",
      "Cross-Origin-Opener-Policy": process.env.TINA4_COOP ?? "same-origin-allow-popups",
    };
    // Cross-Origin-Embedder-Policy is opt-in (ADR-0097): present only when
    // TINA4_COEP names a value the browser recognises.
    const coep = SecurityHeadersMiddleware.resolveCoep();
    if (coep !== null) headers["Cross-Origin-Embedder-Policy"] = coep;
    return headers;
  }

  /** The values a browser recognises in Cross-Origin-Embedder-Policy, matched exactly. */
  static readonly COEP_VALUES: readonly string[] = ["require-corp", "credentialless", "unsafe-none"];

  /** Invalid TINA4_COEP values already warned about (per process). */
  private static coepInvalidWarned = new Set<string>();

  /**
   * The Cross-Origin-Embedder-Policy value to send, or null to send none (ADR-0097).
   *
   * TINA4_COEP is an opt-in with no default: unset or blank sends no header, so a
   * default app embeds cross-origin images, scripts and frames exactly as before.
   * Set it to require-corp or credentialless (with TINA4_COOP=same-origin) and the
   * page becomes crossOriginIsolated, which SharedArrayBuffer and WASM threads
   * need; unsafe-none is sent as written.
   *
   * Any other value sends NO header and logs one warning per distinct value. A
   * browser reads an unrecognised COEP as unsafe-none anyway, so sending it would
   * only make the response look isolated when it is not; refusing a boot or a
   * request over a header would be worse.
   */
  static resolveCoep(): string | null {
    const value = (process.env.TINA4_COEP ?? "").trim();
    if (value === "") return null;
    if (SecurityHeadersMiddleware.COEP_VALUES.includes(value)) return value;
    if (!SecurityHeadersMiddleware.coepInvalidWarned.has(value)) {
      SecurityHeadersMiddleware.coepInvalidWarned.add(value);
      const message = `TINA4_COEP="${value}" is not a Cross-Origin-Embedder-Policy value, so no ` +
        "Cross-Origin-Embedder-Policy header is sent. Use require-corp, credentialless or unsafe-none.";
      try {
        Log.warning(message);
      } catch {
        // Logging must never break a request.
        console.warn(message);
      }
    }
    return null;
  }


  static beforeSecurity(req: Tina4Request, res: Tina4Response): [Tina4Request, Tina4Response] {
    const canonical = SecurityHeadersMiddleware.canonicalHeaders();
    res.header("X-Frame-Options", canonical["X-Frame-Options"]);
    res.header("X-Content-Type-Options", canonical["X-Content-Type-Options"]);

    // HSTS is HTTPS-only (SECHDR-DEC-02): a downgrade-protection header on a
    // plain-HTTP response is inert at best and ships a bad max-age on an
    // unencrypted scheme at worst. Emit it ONLY when TINA4_HSTS is set AND the
    // request is HTTPS (x-forwarded-proto first hop, else the native TLS socket)
    // — the same proxy-aware scheme the session cookie's Secure flag uses.
    const hsts = process.env.TINA4_HSTS ?? "";
    if (hsts && SecurityHeadersMiddleware.isSecureRequest(req)) {
      res.header(
        "Strict-Transport-Security",
        `max-age=${hsts}; includeSubDomains`,
      );
    }

    if (process.env.TINA4_CSP === undefined) {
      SecurityHeadersMiddleware.warnCspDefaultOnce();
    }
    // Content-Security-Policy carries a per-response nonce in style-src AND
    // script-src (ADR-0088), already resolved in canonical, so the framework's
    // own inline <style>/<script> (and user templates using the Frond
    // csp_nonce() global) run under the strict policy without 'unsafe-inline'.
    // Cross-Origin-Opener-Policy severs the window-reference link to a
    // cross-origin opener (closing reverse-tab-nabbing + cross-window XS-Leaks
    // that X-Frame-Options does not). Default same-origin-allow-popups keeps
    // OAuth/payment popups working; TINA4_COOP=same-origin for full isolation,
    // unsafe-none to opt out. Secure-context only (https + http://localhost).
    for (const name of ["Content-Security-Policy", "Referrer-Policy", "X-XSS-Protection", "Permissions-Policy", "Cross-Origin-Opener-Policy"]) {
      res.header(name, canonical[name]);
    }
    // Cross-Origin-Embedder-Policy is opt-in (ADR-0097): canonicalHeaders()
    // carries it only when TINA4_COEP names a value the browser recognises.
    if (canonical["Cross-Origin-Embedder-Policy"] !== undefined) {
      res.header("Cross-Origin-Embedder-Policy", canonical["Cross-Origin-Embedder-Policy"]);
    }

    return [req, res];
  }

  /** Warn-once ledger for the default-CSP heads-up (per process). */
  private static cspDefaultWarned = false;

  /**
   * Warn once per process that the default CSP is in force (TINA4_CSP unset).
   *
   * Secure-by-default keeps `default-src 'self'` (SECHDR-DEC-01), but that
   * default is invisible: it blocks runtime-injected inline styles, cross-origin
   * fonts/scripts/CDNs, `data:` URIs, and cross-origin WebSocket/XHR (a separate
   * API or LiveKit host) — and the failure surfaces only in the browser at
   * runtime, long after a deploy has gone green. So the framework says so once,
   * naming the escape hatch. It NEVER fails the boot or a request — logging a
   * heads-up must not be the reason the server or a request dies. Fires only when
   * TINA4_CSP is ABSENT; setting it (even to empty) is an explicit opt-in.
   */
  private static warnCspDefaultOnce(): void {
    if (SecurityHeadersMiddleware.cspDefaultWarned) return;
    SecurityHeadersMiddleware.cspDefaultWarned = true;
    const message =
      "TINA4_CSP is not set, so Tina4 is serving the default Content-Security-Policy " +
      "\"default-src 'self'\" on every response. The framework injects a per-response " +
      "nonce into style-src and script-src, so its own inline <style>/<script> (and " +
      "your templates using the csp_nonce() Frond global) work under this policy. The " +
      "default still blocks cross-origin fonts/scripts/CDNs, data: URIs, and " +
      "cross-origin WebSocket/XHR (e.g. a separate API or LiveKit host). If your app " +
      "uses any of these, set TINA4_CSP to a policy that allows them (see " +
      "https://tina4.com); to silence this notice without changing behaviour, set " +
      "TINA4_CSP=\"default-src 'self'\".";
    try {
      Log.warning(message);
    } catch {
      // Logging must never break a request.
      console.warn(message);
    }
  }

  /**
   * True when the client request is HTTPS. Proxy-aware and byte-parity with
   * Python (request.is_secure_scheme), PHP (Request::isSecureScheme) and Ruby
   * (Request.secure_scheme?): a TLS-terminating proxy forwards plain HTTP with
   * `x-forwarded-proto`, whose FIRST hop is the client-facing scheme; falling
   * back to the native TLS socket when no such header is present. The header
   * counts only from a proxy listed in TINA4_TRUSTED_PROXIES. Its name is
   * not before- or after-prefixed, so hook discovery never calls it as a hook.
   */
  private static isSecureRequest(req: Tina4Request): boolean {
    const socket = req.socket as { encrypted?: boolean; remoteAddress?: string } | undefined;
    const xfProto = isTrustedProxy(socket?.remoteAddress ?? "")
      ? (req.headers as Record<string, string | string[] | undefined>)["x-forwarded-proto"]
      : undefined;
    const firstHop = (Array.isArray(xfProto) ? xfProto[0] : xfProto)
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    if (firstHop) return firstHop === "https";
    return Boolean(socket?.encrypted);
  }
}

function csrfMethodIsSafe(method: string | undefined): boolean {
  const normalized = (method ?? "GET").toUpperCase();
  return normalized === "GET" || normalized === "HEAD" || normalized === "OPTIONS";
}

function csrfRouteSkips(req: Tina4Request): boolean {
  // #265 / CSRF-DEC-03: .noAuth() no longer skips CSRF — a public form must be
  // open to anonymous visitors AND protected against cross-site posts. Only an
  // explicit .noCsrf() (webhooks / server-to-server callbacks with no browser
  // session) opts out. noAuth controls IDENTITY (who); CSRF controls ORIGIN.
  const route = (req as any)._route ?? (req as any).route;
  return Boolean(route?.noCsrf);
}

function csrfBearerIsValid(req: Tina4Request, secret: string): boolean {
  const authHeader = req.headers.authorization ?? "";
  // The scheme is read with the shared helper, so "bearer" and "BEARER" count
  // like "Bearer" (RFC 9110 s11.1). A value with whitespace around it still
  // does not excuse the request from the form-token check: only
  // "<scheme> <token>" with exactly one space and no padding skips it.
  const bearerToken = bearerFromHeader(authHeader);
  if (!bearerToken || authHeader !== `${authHeader.slice(0, 6)} ${bearerToken}`) return false;
  // The TINA4_API_KEY authenticates a client, not a browser: no form token is
  // asked of it either.
  if (validateApiKey(bearerToken)) return true;
  // Only an IDENTITY token marks an API client; a form token in the Bearer
  // slot is not one and does not skip the check (ADR-0079 s1).
  return isIdentityPayload(validToken(bearerToken, secret));
}

function csrfRequestToken(req: Tina4Request): { token: string; fromQuery: boolean } {
  const query = (req as any).query ?? {};
  if (query.formToken) return { token: "", fromQuery: true };
  const body = (req as any).body;
  if (body && typeof body === "object" && body.formToken) return { token: String(body.formToken), fromQuery: false };
  return { token: String(req.headers["x-form-token"] ?? ""), fromQuery: false };
}

/**
 * The id of the session this request carries, read through the Session's own
 * accessor (getSessionId()), or "" when the request has no session. Never a
 * data key or a field probe: a value stored IN the session is not its id.
 */
function csrfCurrentSessionId(req: Tina4Request): string {
  const session = (req as any).session;
  const sid = typeof session?.getSessionId === "function" ? session.getSessionId() : "";
  return typeof sid === "string" ? sid : "";
}

/**
 * Session binding, fail closed. A token bound to a session (session_id claim)
 * passes only on a request carrying that same session: no session, or another
 * one, is a 403. An unbound token passes only on a request with no session at
 * all - every token Frond renders during a request is bound to that request's
 * session, so an unbound one on a request that HAS a session is a replay. With
 * no session (the session layer is down, ADR-0021) Frond renders unbound
 * tokens itself, so forms keep working through the outage.
 */
function csrfSessionMatches(req: Tina4Request, payload: Record<string, unknown>): boolean {
  const claim = payload.session_id ?? "";
  if (typeof claim !== "string") return false; // not a claim Frond mints
  // "" === "" is the one unbound case that passes: no claim and no session.
  return claim === csrfCurrentSessionId(req);
}

/**
 * The token's binding admits this request. A token rendered for a visitor with
 * no session is bound to the signed tina4_csrf cookie (ADR-0119): it passes only
 * with a cookie the server signed whose value matches the token's binding.
 * Otherwise the session binding decides (csrfSessionMatches): a token minted for
 * one session cannot be replayed against another, and a missing session or a
 * missing claim never switches the check off.
 */
function csrfBindingHolds(req: Tina4Request, payload: Record<string, unknown>, secret: string): boolean {
  if (CSRF_BINDING_CLAIM in payload) {
    const cookies = ((req as any).cookies ?? {}) as Record<string, string>;
    if (!csrfCookieBindingHolds(payload[CSRF_BINDING_CLAIM], cookies[CSRF_COOKIE_NAME], secret)) return false;
    if (!payload.session_id) return true;
  }
  return csrfSessionMatches(req, payload);
}

/**
 * Class-based CSRF middleware using the before/after convention.
 * Validates form tokens on state-changing requests (POST, PUT, PATCH, DELETE).
 *
 * NOT attached by default — a default app has NO CSRF gate because the
 * middleware is NOT attached. Set TINA4_CSRF=true (or 1/yes/on) and the
 * framework auto-attaches it at boot (see attachCsrfFromEnv); or register it
 * explicitly via Router.use(CsrfMiddleware). Once attached it enforces unless
 * the kill switch TINA4_CSRF=false (or 0/no) is set — so with it attached but
 * TINA4_CSRF unset, enforcement is ON (the attach is the opt-in).
 *
 * Behaviour (identical to the Python master, feature 37):
 *   - Skips GET, HEAD, OPTIONS requests.
 *   - Skips routes that opt out with .noCsrf() (server-to-server webhooks).
 *     .noAuth() does NOT skip CSRF (#265): a public form can be open to
 *     anonymous visitors AND still protected against cross-site posts.
 *   - Fails CLOSED: with TINA4_SECRET unset the signing secret resolves to
 *     blank (there is NO built-in default), and a blank HMAC key is publicly
 *     reproducible — so no token can be trusted and every write is rejected
 *     (403). This is the SEC-01 / CSRF-DEC-01 no-default-secret guarantee.
 *   - Skips requests whose Authorization: Bearer value is a valid identity token
 *     or the TINA4_API_KEY (API clients), read exactly as the route gate reads
 *     it: a value with surrounding whitespace does not skip.
 *   - Checks request body formToken then X-Form-Token header.
 *   - Rejects if token found in query string formToken (log warning, 403).
 *   - Validates token with validToken using the resolved SECRET, and enforces
 *     that the token's `type` claim is "form" — a non-form JWT presented in the
 *     formToken slot is rejected (CSRF-DEC-02).
 *   - A token with a csrf_cookie claim (a visitor with no session, ADR-0119)
 *     passes only with the signed tina4_csrf cookie whose value it binds.
 *   - Session binding, fail closed: a token's session_id must equal the id of
 *     the request's session (getSessionId()); a bound token with no session,
 *     or an unbound token on a request that has one, is rejected.
 *   - Every rejection is 403 with the CSRF_INVALID envelope
 *     { error: true, code: "CSRF_INVALID", message, status: 403 }.
 *
 * Usage:
 *   Router.use(CsrfMiddleware);
 */
export class CsrfMiddleware {
  static beforeCsrf(req: Tina4Request, res: Tina4Response): [Tina4Request, Tina4Response] {
    // Every CSRF rejection carries the SAME 403 envelope across all four
    // frameworks (Python master's shape): a real client recognises a CSRF
    // failure by one stable code + status regardless of the framework.
    const reject = (message: string): [Tina4Request, Tina4Response] => {
      res({ error: true, code: "CSRF_INVALID", message, status: HTTP_FORBIDDEN }, HTTP_FORBIDDEN);
      return [req, res];
    };

    // TINA4_CSRF=false (or 0/no) disables all CSRF checks, even when the
    // middleware is attached — the documented kill switch. Unset defaults to
    // enabled (the middleware only runs at all once attached).
    const csrfEnv = process.env.TINA4_CSRF;
    if (csrfEnv === "false" || csrfEnv === "0" || csrfEnv === "no") {
      return [req, res];
    }

    if (csrfMethodIsSafe(req.method) || csrfRouteSkips(req)) return [req, res];

    // Resolve the signing secret ONCE, fail-closed — IDENTICAL to the validator
    // (auth.ts validToken: `secret ?? process.env.TINA4_SECRET ?? ""`). Blank
    // when TINA4_SECRET is unset; there is NO built-in default.
    const secret = process.env.TINA4_SECRET ?? "";

    // BLANK-SECRET HARD-FAIL (SEC-01 / CSRF-DEC-01): a blank HMAC key is
    // publicly reproducible, so a token signed with it (or with the retired
    // public 'tina4-default-secret') is a forgery. Reject every write rather
    // than validate against a guessable key — fail closed, hard.
    if (secret === "") {
      return reject("CSRF token cannot be validated: TINA4_SECRET is not set");
    }

    // Skip requests with a valid Bearer token (API clients). Pass the resolved
    // secret so the Bearer check uses the SAME key as the form-token check.
    if (csrfBearerIsValid(req, secret)) return [req, res];

    // Reject if token is in query string (security risk — a URL leaks through
    // logs, referers and history).
    const requestToken = csrfRequestToken(req);
    if (requestToken.fromQuery) {
      console.warn("[Tina4 CSRF] Token found in query string — rejected for security");
      return reject("Form token must not be sent in the URL query string");
    }

    // Extract token: body first, then header
    const token = requestToken.token;
    if (!token) {
      return reject("Invalid or missing form token");
    }

    // Validate the token signature / expiry against the resolved secret.
    if (!validToken(token, secret)) {
      return reject("Invalid or missing form token");
    }

    const payload = getPayload(token) ?? {};

    // TYPE ENFORCEMENT (CSRF-DEC-02): a valid signature is not enough. A
    // non-form JWT (e.g. an auth/session token) must never be accepted in the
    // formToken slot — the token's `type` claim MUST be "form".
    if (payload.type !== "form") {
      return reject("Invalid or missing form token");
    }

    // Binding — the token must be bound to THIS request: its session, or for
    // a visitor with no session the signed CSRF cookie (see csrfBindingHolds).
    if (!csrfBindingHolds(req, payload, secret)) return reject("Invalid or missing form token");

    return [req, res];
  }
}

/**
 * Auto-attach CsrfMiddleware when TINA4_CSRF is enabled in the environment.
 *
 * CSRF is OFF by default: with TINA4_CSRF unset the middleware is never
 * attached, so a default app has no CSRF gate. Setting TINA4_CSRF to a truthy
 * value (true/1/yes/on, case-insensitive, trimmed) attaches it globally at boot
 * so every state-changing route is gated — the env flag is the switch, no code
 * change needed. Idempotent (MiddlewareRunner.use de-dupes). Returns true when
 * the middleware is now attached.
 *
 * The framework calls this once during startServer (after route discovery,
 * before listen); a false/0/no value still lets an explicit Router.use opt-in
 * be disabled at runtime by the kill switch in beforeCsrf. Mirrors Python's
 * attach_csrf_from_env.
 */
export function attachCsrfFromEnv(): boolean {
  const value = (process.env.TINA4_CSRF ?? "").trim().toLowerCase();
  if (value === "true" || value === "1" || value === "yes" || value === "on") {
    MiddlewareRunner.use(CsrfMiddleware);
    return true;
  }
  return false;
}

// The path only, never req.url: createRequest sets that to the absolute URL
// with its query string, and OAuth codes, reset tokens and API keys ride in
// the query straight into the log. Python, PHP and Ruby log the path too.
function logPath(req: Tina4Request): string {
  return req.path ?? (req.url ?? "/").split("?")[0];
}

// Built-in request logger middleware.
//
// v3.13.14: routes through the Tina4 Log (was a bare console.log) so the
// line gets the same timestamp/level treatment as every other log — human
// in dev, structured JSON in production — and is gated by
// requestLoggingEnabled() (on by default in dev, opt-in in prod via
// TINA4_LOG_REQUESTS). Line format matches Python/PHP/Ruby:
//   METHOD /path -> STATUS (Nms)
export function requestLogger(): Middleware {
  return (req, res, next) => {
    const start = Date.now();

    res.raw.on("finish", () => {
      if (!requestLoggingEnabled()) return;
      const duration = Date.now() - start;
      const status = res.raw.statusCode;
      const method = req.method ?? "?";
      Log.info(`${method} ${logPath(req)} -> ${status} (${duration}ms)`);
    });

    next();
  };
}
