/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Secure-by-default route auth gate — shared by the live server dispatch and the
 * in-process TestClient so the test surface enforces the IDENTICAL gate as
 * production.
 *
 * The TestClient used to match a route and run its handler directly, skipping
 * this check, so a tokenless write returned the handler's 201 in a test while
 * the live server returned 401 — a green test hid a live failure and the
 * verification layer lied. This is the same defect fixed in tina4-python under
 * #PY2; extracting the gate here lets both callers share one implementation.
 */
import { validToken, isIdentityPayload, bearerFromHeader, validateApiKey } from "./auth.js";
import { liveSessionIdentity } from "./ssoIdentity.js";
import type { Tina4Request, Tina4Response } from "./types.js";

/** Just the auth-relevant fields of a matched route. */
export interface AuthGateRoute {
  secure?: boolean;
  noAuth?: boolean;
  /** RBAC guard groups (Feature 138): OR within a group, AND across groups. */
  requiredRoles?: string[][];
  requiredPerms?: string[][];
}

/**
 * A rejection the caller must RENDER (ERR-DEC-02, #342). The gate decides the
 * status and message but does NOT render — the template engine stays out of the
 * auth path's import graph (the auth path imports only node: builtins; see
 * test/authRs256OptIn.test.ts). server.ts, which already depends on Frond,
 * renders this through the shared negotiated renderer.
 */
export interface AuthReject {
  status: number;
  message: string;
}

/**
 * Enforce auth for a matched route.
 *
 * Returns an `AuthReject` (status + message) when the request is REJECTED — the
 * caller must render it and stop (not run the handler). Returns `null` when the
 * route is public OR a valid token was presented (in which case `req.user` is
 * populated and, for a body formToken, a `FreshToken` header is set). Auth is
 * enforced only for a route that is `secure` and not `noAuth` (the dev
 * dashboard registers its own routes `noAuth`).
 *
 * The gate deliberately does NOT render the rejection: rendering needs the
 * template engine, and the auth path's import graph must stay node:-builtins
 * only (#342). server.ts renders what this returns.
 *
 * Token sources, in priority order: `Authorization: Bearer` header (the scheme
 * in any case; the TINA4_API_KEY is also accepted there, with no user attached),
 * a `formToken` in the parsed body, then a session token. The first slot that
 * holds a token decides; only a valid form token is skipped.
 */
export function enforceRouteAuth(
  req: Tina4Request,
  res: Tina4Response,
  match: AuthGateRoute,
): AuthReject | null {
  if (!routeNeedsToken(match)) {
    return null;
  }

  // Token slots in priority order: Bearer header, body formToken (frond.js
  // puts the auth token it received as a FreshToken there), session token.
  // A Bearer token that fails verification is always a 401, even when the body,
  // the session or a live SSO session would authenticate the request: a
  // credential that is presented and fails is never skipped in favour of
  // another. A VALID Frond form token (`type: "form"`) proves where a write came
  // from, not who sent it, so it is skipped and the search moves on (ADR-0079
  // s1). The body slot carries form tokens, so a body token that FAILS (an
  // expired or invalid form token) is skipped too, as if no body token had
  // been sent (ADR-0079 s1.3).
  const unauthorized: AuthReject = { status: 401, message: "Unauthorized" };
  const headerToken = bearerFromHeader(req.headers.authorization);

  // TINA4_API_KEY is accepted in the Bearer slot only, as .env.example
  // documents. It attaches no user, so a route with a role or permission guard
  // still refuses it.
  if (headerToken && validateApiKey(headerToken)) {
    return rbacForbidden(match, null);
  }

  // The accepted token, once a slot accepts one. An object (not three loose
  // lets) because it is written from inside judge().
  const accepted: { payload: Record<string, unknown> | null; source: string; token: string } =
    { payload: null, source: "", token: "" };

  /** "ok" (accepted set), "skip" (a valid form token) or "fail". */
  const judge = (token: string, source: "header" | "body" | "session"): "ok" | "skip" | "fail" => {
    const candidate = validToken(token);
    if (candidate === null) return "fail";
    if (!isIdentityPayload(candidate)) return "skip";
    accepted.payload = candidate; accepted.source = source; accepted.token = token;
    return "ok";
  };

  // Priority 1: Authorization Bearer header
  if (headerToken && judge(headerToken, "header") === "fail") return unauthorized;

  // Priority 2: formToken from request body
  if (!accepted.payload) {
    const bodyToken = (req.body as Record<string, unknown>)?.formToken;
    if (typeof bodyToken === "string" && bodyToken !== "") {
      judge(bodyToken, "body"); // "fail" and "skip" both move on (ADR-0079 s1.3)
    }
  }

  // Priority 3: Session — a provider-verified SSO identity while it is live
  // (ADR-0079 s5), then the session token.
  if (!accepted.payload) {
    const identity = liveSessionIdentity((req as any).session?.get?.("_tina4_sso"));
    if (identity) {
      req.user = identity;
      // RBAC guards apply to the SSO identity too (Feature 138).
      return rbacForbidden(match, identity);
    }
    const sessionToken = (req as any).session?.get?.("token") as string | undefined;
    if (sessionToken) {
      judge(sessionToken, "session");
    }
  }

  if (!accepted.payload) {
    // ERR-DEC-02 (#342): the caller negotiates — a browser gets errors/401.twig,
    // an API client the JSON envelope. Was an unconditional raw JSON write here.
    return unauthorized;
  }

  req.user = accepted.payload;

  // When a body token authenticates, hand the same token back as FreshToken so
  // frond.js can send it in the Authorization header from now on. It is NOT
  // re-signed with a new lifetime: renewal here would let one token be kept
  // alive for ever, so it keeps the expiry it arrived with.
  if (accepted.source === "body") {
    res.header("FreshToken", accepted.token);
  }

  // ── RBAC guards (Feature 138): authorization AFTER authentication ──
  // Auth has passed (401 ruled out above). If the route carries role/permission
  // guards, the verified payload must satisfy them, else 403.
  return rbacForbidden(match, req.user);
}

/**
 * Whether the gate asks for a token on this route: a `secure` route not marked
 * `noAuth`, or any route with a role or permission guard, in whichever order
 * .noAuth() and .role()/.can() were chained (without a token the guard could
 * never be satisfied).
 */
function routeNeedsToken(match: AuthGateRoute): boolean {
  if (match.secure === true && match.noAuth !== true) return true;
  return (match.requiredRoles?.length ?? 0) > 0 || (match.requiredPerms?.length ?? 0) > 0;
}

/** Read a claim as a list of strings; coerce a legacy singular string. */
function rbacClaimList(subject: Record<string, unknown>, key: string, legacy?: string): string[] {
  const coerce = (v: unknown): string[] => {
    if (typeof v === "string") return v === "" ? [] : [v];
    if (Array.isArray(v)) return v.map((x) => String(x)).filter((x) => x !== "");
    return [];
  };
  let out = coerce(subject[key]);
  if (out.length === 0 && legacy) out = coerce(subject[legacy]);
  return out;
}

/**
 * True if any GRANTED permission satisfies the concrete REQUIRED one.
 * `*` grants everything; `posts.*` grants `posts.<...>` on the dot boundary.
 */
function rbacPermGranted(granted: string[], required: string): boolean {
  return granted.some(
    (g) => g === "*" || g === required || (g.endsWith(".*") && required.startsWith(g.slice(0, -1))),
  );
}

/**
 * Write a 403 and return `true` when a route's RBAC guards are not satisfied by
 * the verified payload; return `false` (no write) when authorised or unguarded.
 * AND across guard groups, OR within a group. Feature 138 / ADR-0058.
 */
function rbacForbidden(match: AuthGateRoute, payload: unknown): AuthReject | null {
  const requiredRoles = match.requiredRoles ?? [];
  const requiredPerms = match.requiredPerms ?? [];
  if (requiredRoles.length === 0 && requiredPerms.length === 0) {
    return null;
  }
  const subject =
    payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};

  // ERR-DEC-02 (#342): the caller negotiates the 403 (HTML page vs JSON
  // envelope) — the gate only decides the refusal.
  const forbidden: AuthReject = { status: 403, message: "Forbidden" };
  const roles = rbacClaimList(subject, "roles", "role");
  for (const group of requiredRoles) {
    if (!group.some((r) => roles.includes(r))) return forbidden;
  }
  const perms = rbacClaimList(subject, "permissions");
  for (const group of requiredPerms) {
    if (!group.some((p) => rbacPermGranted(perms, p))) return forbidden;
  }
  return null;
}
