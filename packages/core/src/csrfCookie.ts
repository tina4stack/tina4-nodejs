/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The signed CSRF cookie for visitors without a session (ADR-0119).
 *
 * When form_token() renders for a visitor with no session, the token is bound to
 * a random value the browser keeps in the `tina4_csrf` cookie instead of to a
 * stored session, so an anonymous form page writes nothing to the session store.
 *
 * - The cookie is `<value>.<signature>`: the value is 32 random bytes, the
 *   signature an HMAC-SHA256 of it under TINA4_SECRET. A cookie the server did
 *   not sign is ignored, so a sibling subdomain cannot plant a value of its choice.
 * - The token carries a keyed hash of the value (the `csrf_cookie` claim), never
 *   the value itself.
 * - A response that sets the cookie or carries a cookie-bound token is sent with
 *   `Cache-Control: no-store` and the response cache never stores it: a stored
 *   page would hand one visitor's token to every later visitor.
 *
 * The format is pinned by csrf_contract.json (`csrf_cookie`), identical in the
 * four frameworks.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isTrustedProxy } from "./trustedProxy.js";

export const CSRF_COOKIE_NAME = "tina4_csrf";
export const CSRF_BINDING_CLAIM = "csrf_cookie";

const SIGNATURE_LABEL = "tina4-csrf-cookie|";
const BINDING_LABEL = "tina4-csrf-binding|";
const VALUE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function mac(secret: string, label: string, value: string): string {
  return createHmac("sha256", secret).update(label + value, "utf8").digest("base64url");
}

function sameString(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A fresh cookie value: 32 bytes from the secure random source. */
export function newCsrfCookieValue(): string {
  return randomBytes(32).toString("base64url");
}

/** The cookie for `value`: `<value>.<signature>`. */
export function signCsrfCookie(value: string, secret: string): string {
  return `${value}.${mac(secret, SIGNATURE_LABEL, value)}`;
}

/** The keyed hash of `value` a form token carries in its csrf_cookie claim. */
export function csrfCookieBinding(value: string, secret: string): string {
  return mac(secret, BINDING_LABEL, value);
}

/** The value inside a cookie whose signature verifies, else null. */
export function verifiedCsrfCookieValue(cookie: unknown, secret: string): string | null {
  if (!secret || typeof cookie !== "string") return null;
  const dot = cookie.indexOf(".");
  if (dot < 0) return null;
  const value = cookie.slice(0, dot);
  const signature = cookie.slice(dot + 1);
  if (!VALUE_PATTERN.test(value)) return null;
  return sameString(signature, mac(secret, SIGNATURE_LABEL, value)) ? value : null;
}

/** Whether a token's csrf_cookie claim matches a cookie the server signed. */
export function csrfCookieBindingHolds(claim: unknown, cookie: unknown, secret: string): boolean {
  const value = verifiedCsrfCookieValue(cookie, secret);
  if (value === null || typeof claim !== "string") return false;
  return sameString(claim, csrfCookieBinding(value, secret));
}

/** What this request did with the cookie. */
interface CsrfCookieState {
  incoming: string | null;
  value: string | null;
  issue: boolean;
  used: boolean;
}

const store = new AsyncLocalStorage<CsrfCookieState>();

/** Run `fn` in a request scope that records what form_token() did with the cookie. */
export function runWithCsrfCookie<T>(fn: () => T): T {
  return store.run({ incoming: null, value: null, issue: false, used: false }, fn);
}

/** The value of one cookie in a Cookie header, or null. */
function cookieFromHeader(header: string | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) return trimmed.slice(name.length + 1);
  }
  return null;
}

/**
 * The cookie value this request's anonymous form token binds to, or null outside
 * a request. The value of a valid incoming cookie is kept, so a second tab does
 * not invalidate the first one's form; otherwise a new value is minted and the
 * response will set it.
 */
export function csrfCookieBindValue(secret: string): string | null {
  const state = store.getStore();
  if (!state) return null;
  if (state.value === null) {
    state.value = verifiedCsrfCookieValue(state.incoming, secret);
    if (state.value === null) {
      state.value = newCsrfCookieValue();
      state.issue = true;
    }
  }
  state.used = true;
  return state.value;
}

/** The csrf_cookie claim for this request's anonymous form token, or "" outside a request. */
export function currentCsrfCookieBinding(secret: string): string {
  const value = csrfCookieBindValue(secret);
  return value === null ? "" : csrfCookieBinding(value, secret);
}

/** Whether this request rendered a cookie-bound form token. */
export function csrfCookieInUse(): boolean {
  return store.getStore()?.used === true;
}

/** Whether the request is HTTPS: its own socket, or X-Forwarded-Proto from a trusted proxy. */
function requestIsHttps(rawReq: IncomingMessage): boolean {
  const socket = rawReq.socket as { encrypted?: boolean; remoteAddress?: string } | undefined;
  const xfProto = rawReq.headers["x-forwarded-proto"];
  const forwarded = isTrustedProxy(socket?.remoteAddress ?? "")
    ? String((Array.isArray(xfProto) ? xfProto[0] : xfProto) ?? "").trim()
    : "";
  if (forwarded !== "") return forwarded.split(",")[0].trim().toLowerCase() === "https";
  return socket?.encrypted === true;
}

/**
 * Read the incoming tina4_csrf cookie, and on the way out mark a response that
 * carries a cookie-bound token as never cacheable and set the cookie when this
 * request minted it (ADR-0119). Wraps end() and writeHead() like the session
 * finaliser, so it runs after every after-hook (and after the response cache's
 * own end() wrapper, which is installed later and so runs first) and still
 * reaches a streamed response's head.
 */
export function csrfCookieIntercept(rawReq: IncomingMessage, rawRes: ServerResponse): void {
  const state = store.getStore();
  if (!state) return;
  state.incoming = cookieFromHeader(rawReq.headers.cookie, CSRF_COOKIE_NAME);

  let applied = false;
  for (const method of ["end", "writeHead"] as const) {
    const original = (rawRes[method] as (...a: any[]) => any).bind(rawRes);
    (rawRes as any)[method] = function (...args: any[]) {
      if (!applied && !rawRes.headersSent && state.used) {
        applied = true;
        applyCsrfCookie(rawReq, rawRes, state, method === "writeHead" ? args : []);
      }
      return original(...args);
    };
  }
}

/** Mark the response never cacheable, and set the cookie when this request minted it. */
function applyCsrfCookie(
  rawReq: IncomingMessage,
  rawRes: ServerResponse,
  state: CsrfCookieState,
  writeHeadArgs: any[],
): void {
  rawRes.setHeader("Cache-Control", "no-store");
  // writeHead(status, headers) lets its own headers win over setHeader(): a
  // Cache-Control passed there is replaced too.
  for (const arg of writeHeadArgs) replaceCacheControl(arg);
  if (state.issue && state.value !== null) {
    rawRes.appendHeader("Set-Cookie", csrfSetCookie(rawReq, state.value));
  }
}

function replaceCacheControl(headers: unknown): void {
  if (!headers || typeof headers !== "object" || Array.isArray(headers) || Buffer.isBuffer(headers)) return;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "cache-control") (headers as Record<string, unknown>)[key] = "no-store";
  }
}

/** The Set-Cookie value for a newly minted cookie: browser-session lifetime, no Max-Age. */
function csrfSetCookie(rawReq: IncomingMessage, value: string): string {
  const attributes = [
    `${CSRF_COOKIE_NAME}=${signCsrfCookie(value, process.env.TINA4_SECRET ?? "")}`,
    "Path=/", "HttpOnly", "SameSite=Lax",
  ];
  if (requestIsHttps(rawReq)) attributes.push("Secure");
  return attributes.join("; ");
}
