/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A token that has already expired, for tests.
 *
 * getToken always stamps its own exp, and a lifetime of 0 or less now means the
 * configured default lifetime, so the expired token is signed here: a real
 * HMAC over the real key (TINA4_SECRET unless one is passed) with the configured
 * HMAC algorithm, carrying an exp that passed a minute ago. Only its expiry
 * makes it invalid.
 */
import { createHmac } from "node:crypto";

const DIGESTS: Record<string, string> = { HS256: "sha256", HS384: "sha384", HS512: "sha512" };

export function expiredToken(payload: Record<string, unknown>, secret?: string): string {
  const key = secret ?? process.env.TINA4_SECRET ?? "";
  const alg = (process.env.TINA4_JWT_ALGORITHM || "HS256").trim();
  const digest = DIGESTS[alg] ?? "sha256";
  const now = Math.floor(Date.now() / 1000);
  const b64 = (s: string): string => Buffer.from(s).toString("base64url");
  const input = `${b64(JSON.stringify({ alg: DIGESTS[alg] ? alg : "HS256", typ: "JWT" }))}.${b64(
    JSON.stringify({ ...payload, iat: now - 120, exp: now - 60 }),
  )}`;
  return `${input}.${createHmac(digest, key).update(input).digest("base64url")}`;
}
