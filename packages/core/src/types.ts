/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import type { IncomingMessage, ServerResponse } from "node:http";

export interface UploadedFile {
  fieldName: string;
  filename: string;
  type: string;
  content: Buffer;
  size: number;
}

export interface Tina4Session {
  get(key: string, defaultValue?: unknown): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  clear(): void;
  save(): void;
  /** Carry the data to a new session id (call it at sign-in). Null when the session already ended. */
  regenerate(): string | null;
  /** End the session: its stored data is removed and the cookie expired (call it at sign-out). */
  destroy(): void;
  readonly id: string;
}

export interface Tina4Request extends IncomingMessage {
  /**
   * Path params. Typed params arrive coerced: `{id:int}`/`{id:integer}` and
   * `{p:float}`/`{p:number}` are JS `number`s; every other type and untyped
   * `{id}` stay `string` (parity with Python/PHP/Ruby). ROUTE-ONLY — never
   * the query string or body (REQ-PARAM-POLLUTION, 3.13.99). Writable: the
   * router assigns it AFTER createRequest() builds the wire-derived fields
   * below, once a route has matched.
   */
  params: Record<string, string | number>;
  /**
   * Core wire-derived fields below are `readonly` (REQ-IMMUTABILITY-DIVERGE,
   * 3.13.99) — set once in createRequest() and never reassigned afterward,
   * matching PHP's `readonly` properties and Ruby's writer-less attr_reader
   * (the two languages already at this posture; this is TS-compile-time
   * only, like PHP/Ruby's enforcement is at their own language boundary).
   * `params`/`body`/`files`/`session`/`user` stay mutable: the router and
   * middleware legitimately set them after construction.
   */
  readonly query: Record<string, string>;
  /**
   * Request path only — no query string. Matches `request.path` in
   * Python/PHP/Ruby. Example: `/users/42`. It is the path the router matches:
   * every percent-escape decoded once except %2F and %25 (matchablePath), so a
   * middleware that decides by path reads the same path the router does.
   */
  readonly path: string;
  /** Request path exactly as sent, still percent-encoded. */
  readonly rawPath: string;
  /**
   * Raw query string with no leading "?". Matches `request.query_string`
   * (Python/Ruby) and `request.queryString` (PHP). Example: `"page=2"`.
   */
  readonly queryString: string;
  /**
   * Full absolute URL — `scheme://host[:port]/path[?query]`.
   * Honours X-Forwarded-Proto / X-Forwarded-Host. Matches PHP/Ruby/Python parity.
   *
   * Note: this overrides Node's native `IncomingMessage.url` (which contains
   * only path+query). Inside Tina4 handlers, `req.url` is always the full URL.
   */
  readonly url: string;
  body: unknown;
  /**
   * The clean data a route's shape read from the body (ADR-0124): every
   * declared field converted to its kind. Null on a route without a shape.
   */
  data: any;
  readonly ip: string;
  /**
   * Raw socket peer address - NEVER honours X-Forwarded-For (which any
   * caller can spoof), so it can be trusted for security decisions.
   * Empty for in-process / synthetic requests. Parity with Python's
   * request.remote_ip and PHP's Request::$remoteIp.
   */
  readonly remoteIp: string;
  files: Record<string, UploadedFile | UploadedFile[]>;
  readonly cookies: Record<string, string>;
  readonly contentType: string;
  /**
   * NULL when the session backend was unusable for this request (ADR-0021).
   * The request path logs the failure and degrades rather than 500-ing, so a
   * request really can arrive without a session and the type has to say so -
   * `req.session?.get(...)`. Parity with Python, where `request.session` is
   * `None` on the same path.
   */
  session: Tina4Session | null;
  user?: Record<string, unknown>;
  /** Get a specific header value by name (case-insensitive). */
  header(name: string): string | undefined;
  /** Extract the Bearer token from the Authorization header. */
  bearerToken(): string | null;
  /**
   * Get a parameter by key from merged params (route + query). Route params
   * may be coerced numbers (e.g. `{id:int}`); query params are always strings.
   */
  param(key: string, defaultValue?: string | number): string | number | undefined;
  /**
   * Parse the request body based on content type. `routeLimit` is the matched
   * route's own `maxBodySize` (ADR-0121); undefined means TINA4_MAX_UPLOAD_SIZE.
   */
  parseBody(routeLimit?: number): Promise<void>;
}

export interface CookieOptions {
  maxAge?: number;
  expires?: Date;
  path?: string;
  domain?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface Tina4ResponseMethods {
  /** Strict JSON (ADR-0050). Raises ResponseSerializationError before anything changes. */
  json(data: unknown, status?: number): Tina4Response;
  /** text/html; charset=utf-8. A string only: an object is a TypeError, never its string form. */
  html(content: string, status?: number): Tina4Response;
  /** text/plain; charset=utf-8. A string only. */
  text(content: string, status?: number): Tina4Response;
  /** application/xml; charset=utf-8. A string only. */
  xml(content: string, status?: number): Tina4Response;
  /** Bytes unchanged, as the validated content type or application/octet-stream. */
  binary(data: Uint8Array, status?: number, contentType?: string): Tina4Response;
  /** Set the status: an integer 200 through 599, else RangeError. */
  status(code: number): Tina4Response;
  /** Replace a header; names are case-insensitive. */
  header(name: string, value: string | number | readonly string[]): Tina4Response;
  /** Append a header value (the neutral add_header). */
  addHeader(name: string, value: string): Tina4Response;
  /** Automatic selection: the same table as a handler's return value. */
  send(data?: unknown, statusCode?: number, contentType?: string): Tina4Response;
  /** 301, 302 (default), 303, 307 or 308; no body, no Content-Type. */
  redirect(url: string, code?: number): Tina4Response;
  cookie(name: string, value: string, options?: CookieOptions): Tina4Response;
  clearCookie(name: string, options?: CookieOptions): Tina4Response;
  /**
   * Serve a readable regular file, streamed at commit (ADR-0050): the six
   * canonical arguments positionally, or as one options object.
   */
  file(
    path: string,
    status?: number | {
      status?: number;
      contentType?: string | null;
      download?: boolean;
      filename?: string | null;
      root?: string | null;
    },
    contentType?: string | null,
    download?: boolean,
    filename?: string | null,
    root?: string | null,
  ): Tina4Response;
  error(code: string, message: string, status?: number): Tina4Response;
  render(template: string, data?: Record<string, unknown>, status?: number, templateDir?: string): Promise<Tina4Response>;
  /**
   * Stream response from an async generator (SSE or chunked). String chunks
   * are sent as UTF-8; Buffer / Uint8Array chunks are sent byte-for-byte.
   * The one exception to the buffered builder: a stream commits on its first chunk.
   */
  stream(source: AsyncIterable<string | Uint8Array>, contentType?: string): Promise<Tina4Response>;
  /** The status the builder holds. */
  getStatus(): number;
  /** One header the builder holds (case-insensitive name). */
  getHeader(name: string): string | number | string[] | undefined;
  /** Every header the builder holds, names lower-cased. */
  getHeaders(): Record<string, string | number | string[] | undefined>;
  /** The buffered body, or null when none is selected (or a file will be streamed). */
  getBody(): Buffer | null;
  /** The underlying ServerResponse for advanced use */
  raw: ServerResponse;
  /**
   * This response's Content-Security-Policy nonce (ADR-0088). `runDispatch()`
   * mints one per request and publishes it on the async-context (csp.ts) so the
   * framework's inline `<style>`/`<script>`, the Frond `csp_nonce()` global, and
   * the value the security middleware names in the header all agree. Stamp it on
   * any inline block a route emits: `<script nonce="${res.cspNonce}">`.
   */
  cspNonce: string;
}

/**
 * Tina4 Response — the request's one buffered builder, callable AND with
 * methods. Nothing writes to the socket until the dispatcher commits it.
 *
 *   return response({ users: [] });                    // JSON
 *   return response({ ok: true }, HTTP_CREATED);       // JSON with status
 *   return response.html("<h1>Hi</h1>");               // HTML is always explicit
 *   return response("Not found", HTTP_NOT_FOUND);      // Plain text (a string is never sniffed)
 *   return response(data, HTTP_OK, APPLICATION_JSON);  // Explicit
 *   return response.json(data, 201);                   // Explicit method
 *   return response.redirect("/login");                // Special case
 */
export type Tina4Response =
  ((data?: unknown, statusCode?: number, contentType?: string) => Tina4Response)
  & Tina4ResponseMethods;

// A route handler may resolve `void` (it wrote to `res` directly) OR return the
// `Tina4Response` from `res.json(...)` / `response(...)` - the established
// convention across the framework's own routes, realtime handlers, and the
// `generate` scaffolding (`return res.json(...)`). The dispatcher tolerates a
// returned response; the type just has to allow it.
export type RouteHandler = (
  req: Tina4Request,
  res: Tina4Response,
) => Tina4Response | void | Promise<Tina4Response | void>;

export interface RouteDefinition {
  method: string;
  pattern: string;
  handler: RouteHandler;
  filePath?: string;
  meta?: RouteMeta;
  /** Middleware functions and/or string specs (e.g. "ResponseCache:300"). */
  middlewares?: MiddlewareSpec[];
  /** Template file to render when handler returns a plain object */
  template?: string;
  /** Whether this route requires bearer-token authentication */
  secure?: boolean;
  /** Whether this route's response should be cached */
  cached?: boolean;
  /** Opt out of secure-by-default auth on write routes */
  noAuth?: boolean;
  /** Opt out of CSRF form-token validation (webhooks / server-to-server callbacks) — #265 */
  noCsrf?: boolean;
  /**
   * This route's request body cap in bytes, replacing TINA4_MAX_UPLOAD_SIZE on
   * it (ADR-0121). A whole number >= 0; anything else throws at registration.
   */
  maxBodySize?: number;
  /** RBAC role guard groups (Feature 138): OR within a group, AND across groups */
  requiredRoles?: string[][];
  /** RBAC permission guard groups (Feature 138) */
  requiredPerms?: string[][];
  /**
   * The shape this route reads its body against before the handler runs
   * (ADR-0124). Bad data is answered 400 VALIDATION_FAILED and the handler
   * isn't called; good data is `request.data`.
   */
  accepts?: RouteShape;
}

/**
 * A shape class as the router and the server see it (ADR-0124). They know it
 * by its brand, Symbol.for("tina4.shape"), so neither imports the shapes
 * module and an app that declares no shape never loads it.
 */
export interface RouteShape {
  readonly name: string;
  readonly refuseUnknown?: boolean;
  /** The clean data, or throws a ShapeError carrying `problems`. */
  read(data: unknown): unknown;
  /** The compiled fields; throws TypeError on a field a shape can't read. */
  shapeFields(): unknown[];
}

export interface RouteMeta {
  summary?: string;
  description?: string;
  tags?: string[];
  responses?: Record<string, { description: string }>;
  /** Request-body example surfaced in the OpenAPI requestBody. */
  example?: unknown;
  /** Marks the operation deprecated in the spec. */
  deprecated?: boolean;
  /**
   * Per-route security requirement (v3.13.42). Overrides the default scheme.
   * Accepted forms (normalized by the generator into a security-requirement list):
   *   "bearerAuth"                          -> [{ bearerAuth: [] }]
   *   "public" | "none" | []                -> [] (explicitly no auth)
   *   { apiKeyAuth: [] }                    -> [{ apiKeyAuth: [] }]   (AND within one map)
   *   [{ oauth2: ["read"] }, { bearerAuth: [] }]  -> verbatim (OR across maps)
   */
  security?: string | string[] | Record<string, string[]> | Array<Record<string, string[]>>;
  /** Scopes for a single named scheme passed as `security: "oauth2"` + `scopes: [...]`. */
  scopes?: string[];
  /**
   * Reference a registered component schema as the request body (v3.13.42):
   *   requestSchema: "CreateUser"  OR  { name: "CreateUser", contentType: "application/json" }
   * Emits `$ref: #/components/schemas/CreateUser` and lands the schema in components.schemas.
   */
  requestSchema?: string | { name: string; contentType?: string };
  /**
   * Reference registered component schemas as response bodies, keyed by status (v3.13.42):
   *   responseSchemas: { 200: "User", 201: { name: "User", isList: true } }
   */
  responseSchemas?: Record<string, string | { name: string; isList?: boolean }>;
}

export interface Tina4Config {
  port?: number;
  host?: string;
  /** Base directory for the project. When set, routesDir, modelsDir, templatesDir,
   *  and staticDir are resolved relative to this path instead of process.cwd(). */
  basePath?: string;
  routesDir?: string;
  /**
   * Never open a browser on start (ADR-0070 rule 3, the programmatic
   * --no-browser). It can only veto: false does not force one open.
   */
  noBrowser?: boolean;
  modelsDir?: string;
  templatesDir?: string;
  staticDir?: string;
  database?: {
    type?: "sqlite" | "postgres" | "mysql";
    path?: string;
    url?: string;
  };
}

export type Middleware = (
  req: Tina4Request,
  res: Tina4Response,
  next: () => void
) => void | Promise<void>;

/**
 * A class-based middleware: static `beforeX` / `afterX` hooks discovered by
 * `MiddlewareRunner`. The hooks are a NAMING CONVENTION, not an interface —
 * exactly as in Python/PHP/Ruby — so this is deliberately just "a class".
 */
export type MiddlewareClass = abstract new (...args: never[]) => unknown;

/**
 * A route middleware entry: a middleware function, a middleware CLASS, or a
 * string spec resolved by the router to a built-in middleware.
 *
 * String forms (parity with Python/PHP/Ruby):
 *   "ResponseCache"      → responseCache() with the default/env TTL
 *   "ResponseCache:300"  → responseCache({ ttl: 300 })
 *
 * The router resolves string specs to middleware functions when the route
 * runs, so callers can register a response-cache middleware without importing
 * `responseCache`. A CLASS runs its beforeX/afterX hooks through the same
 * `MiddlewareRunner` as global middleware — Python and PHP already ran
 * per-route class hooks; Node used to invoke every spec as `mw(req, res, next)`
 * and a class was therefore inert.
 */
export type MiddlewareSpec = Middleware | MiddlewareClass | string;

/**
 * Handler for WebSocket routes.
 * connection — object with send/broadcast/close methods and route params.
 * event — one of "open", "message", or "close".
 * data — the incoming text message (only present for "message" events).
 */
export type WebSocketRouteHandler = ((
  connection: import("./websocketConnection.js").WebSocketConnection,
  event: "open" | "message" | "close",
  data: string,
) => void | Promise<void>) & {
  /**
   * Decorator-style secured flag — mirrors Python's `handler._secured`. When
   * truthy the WS route requires a valid JWT on the upgrade. `Router.websocket`
   * reads this into the route's `authRequired`. Lets a handler be marked
   * secured in EITHER order (before or after registration).
   */
  _secured?: boolean;
};

export interface WebSocketRouteDefinition {
  pattern: string;
  handler: WebSocketRouteHandler;
  /**
   * True when this WS route requires a valid JWT on the upgrade. Public by
   * default (mirrors GET). Set imperatively via `Router.websocket(path, fn,
   * { secured: true })` / the returned `.secure()`, or by a `_secured` flag on
   * the handler (decorator style).
   */
  authRequired?: boolean;
}
