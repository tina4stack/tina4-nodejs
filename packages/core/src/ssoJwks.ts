/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * ID-token verification against the provider's JWKS (ADR-0114), in both SSO modes.
 * node:crypto does the signature maths; this module only parses and checks.
 * sso.ts imports it lazily, on the first ID-token verification, so it is not part of
 * the eager @tina4/core graph.
 */
import { createPublicKey, timingSafeEqual, verify as verifySignature, type KeyObject } from "node:crypto";
import { SsoError } from "./sso.js";

type Json = Record<string, any>;

/**
 * Only these algorithms are accepted, each pinned to the key type (and curve) that
 * may verify it. none, HS* and everything else are refused before a key is used.
 */
const ALGORITHMS: Record<string, { kty: string; crv?: string }> = {
  RS256: { kty: "RSA" },
  ES256: { kty: "EC", crv: "P-256" },
};

/** At most one unknown-kid refetch per window (ms): invented kids never become a fetch per request. */
const REFETCH_COOLDOWN_MS = 60_000;

const NO_KEY_ID = "OIDC ID token has no key id";

/** An RFC 7519 NumericDate: a JSON number. */
function numeric(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function equal(left: unknown, right: unknown): boolean {
  const a = Buffer.from(String(left ?? "")); const b = Buffer.from(String(right ?? ""));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Verifies ID tokens for one issuer and client, caching the provider's keys by kid. */
export class JwksVerifier {
  private keys: Map<string, Json> | null = null;
  private published: Json[] = [];
  private loadedAt = 0;
  private refetchedAt: number | null = null;

  constructor(
    private readonly issuer: string,
    private readonly clientId: string,
    private readonly clockSkew: number,
    private readonly fetchJwks: () => Promise<Json>,
    private readonly maxAgeSeconds = 3600,
  ) {}

  /** The verified claims of an ID token, or SsoError. An undefined nonce skips the nonce check. */
  /**
   * `signature = false` checks the claims only and leaves the signature to TLS, for a
   * token received straight from the token endpoint (OIDC Core 3.1.3.7).
   */
  async verify(token: unknown, nonce?: string, signature = true): Promise<Json> {
    const { parts, header, claims, signature: rawSignature } = JwksVerifier.parse(token);
    if (signature) {
      const { alg, kid } = JwksVerifier.algorithm(header);
      const key = JwksVerifier.publicKey(await this.signingKey(kid, alg), alg);
      JwksVerifier.checkSignature(alg, key, Buffer.from(`${parts[0]}.${parts[1]}`), rawSignature);
    }
    this.checkClaims(claims, nonce);
    return claims;
  }

  private static parse(token: unknown): { parts: string[]; header: Json; claims: Json; signature: Buffer } {
    const parts = typeof token === "string" ? token.split(".") : [];
    if (parts.length !== 3) throw new SsoError("OIDC ID token is malformed");
    let header: unknown; let claims: unknown;
    try {
      header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
      claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    } catch { throw new SsoError("OIDC ID token is malformed"); }
    const object = (value: unknown) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
    if (!object(header) || !object(claims)) throw new SsoError("OIDC ID token is malformed");
    return { parts, header: header as Json, claims: claims as Json, signature: Buffer.from(parts[2], "base64url") };
  }

  private static algorithm(header: Json): { alg: string; kid: string | undefined } {
    const { alg, kid } = header;
    if (typeof alg !== "string" || !Object.hasOwn(ALGORITHMS, alg)) throw new SsoError("OIDC ID token algorithm is not allowed");
    if (kid !== undefined && (typeof kid !== "string" || !kid)) throw new SsoError(NO_KEY_ID);
    return { alg, kid };
  }

  /** Fetch the key set and REPLACE the cache, so a key the provider removed stops verifying. */
  private async load(): Promise<void> {
    const keys = (await this.fetchJwks()).keys;
    if (!Array.isArray(keys)) throw new SsoError("OIDC JWKS is malformed");
    this.published = keys.filter((key: unknown) => Boolean(key) && typeof key === "object" && !Array.isArray(key));
    this.keys = new Map(this.published.filter((key) => typeof key.kid === "string").map((key) => [key.kid, key]));
    this.loadedAt = Date.now();
  }

  /**
   * The JWK for kid, or the one key that fits alg when the token names none. The set
   * is fetched on first use and again once older than the max age; an unknown kid
   * refetches once, unless this verification already fetched, at most once per cooldown.
   */
  private async signingKey(kid: string | undefined, alg: string): Promise<Json> {
    const now = Date.now();
    const fresh = !this.keys || now - this.loadedAt >= this.maxAgeSeconds * 1000;
    if (fresh) await this.load();
    if (kid === undefined) return this.onlyFittingKey(alg);
    if (!this.keys!.has(kid) && !fresh && (this.refetchedAt === null || now - this.refetchedAt >= REFETCH_COOLDOWN_MS)) {
      this.refetchedAt = now;
      await this.load();
    }
    const key = this.keys!.get(kid);
    if (!key) throw new SsoError("OIDC ID token signing key is unknown");
    return key;
  }

  /** A token without a kid is verified only when exactly one published key fits its algorithm. */
  private onlyFittingKey(alg: string): Json {
    const fitting = this.published.filter((key) => JwksVerifier.fits(key, alg));
    if (fitting.length !== 1) throw new SsoError(NO_KEY_ID);
    return fitting[0];
  }

  /** A key of the algorithm's type (and curve) whose own use and alg agree with it. */
  private static fits(jwk: Json, alg: string): boolean {
    const { kty, crv } = ALGORITHMS[alg];
    if (jwk.kty !== kty || (crv && jwk.crv !== crv)) return false;
    return (jwk.use ?? "sig") === "sig" && (jwk.alg ?? alg) === alg;
  }

  /** Import a JWK the algorithm may use. */
  private static publicKey(jwk: Json, alg: string): KeyObject {
    if (!JwksVerifier.fits(jwk, alg)) throw new SsoError("OIDC ID token signing key does not match its algorithm");
    const { kty, crv } = ALGORITHMS[alg];
    const material = kty === "RSA" ? { kty, n: jwk.n, e: jwk.e } : { kty, crv, x: jwk.x, y: jwk.y };
    try { return createPublicKey({ key: material as any, format: "jwk" }); }
    catch { throw new SsoError("OIDC ID token signing key is malformed"); }
  }

  private static checkSignature(alg: string, key: KeyObject, signingInput: Buffer, signature: Buffer): void {
    let valid = false;
    try {
      valid = alg === "ES256"
        ? signature.length === 64 && verifySignature("sha256", signingInput, { key, dsaEncoding: "ieee-p1363" }, signature)
        : verifySignature("sha256", signingInput, key, signature);
    } catch { valid = false; }
    if (!valid) throw new SsoError("OIDC ID token signature is invalid");
  }

  private checkClaims(claims: Json, nonce?: string): void {
    if (typeof claims.sub !== "string" || !claims.sub) throw new SsoError("OIDC ID token has no subject");
    if (claims.iss !== this.issuer) throw new SsoError("OIDC ID token issuer mismatch");
    this.checkAudience(claims);
    this.checkTimes(claims);
    if (nonce !== undefined && !equal(claims.nonce, nonce)) throw new SsoError("OIDC ID token nonce mismatch");
  }

  private checkAudience(claims: Json): void {
    const audience = claims.aud;
    const valid = typeof audience === "string" ? audience === this.clientId : Array.isArray(audience) && audience.includes(this.clientId);
    if (!valid) throw new SsoError("OIDC ID token audience mismatch");
    if ("azp" in claims && claims.azp !== this.clientId) throw new SsoError("OIDC ID token authorized party mismatch");
  }

  private checkTimes(claims: Json): void {
    const now = Date.now() / 1000;
    if (!numeric(claims.exp)) throw new SsoError("OIDC ID token exp is missing or invalid");
    if (now >= claims.exp + this.clockSkew) throw new SsoError("OIDC ID token has expired");
    if (!numeric(claims.iat)) throw new SsoError("OIDC ID token iat is missing or invalid");
    if (claims.iat > now + this.clockSkew) throw new SsoError("OIDC ID token was issued in the future");
    if (!("nbf" in claims)) return;
    if (!numeric(claims.nbf)) throw new SsoError("OIDC ID token nbf is invalid");
    if (now < claims.nbf - this.clockSkew) throw new SsoError("OIDC ID token is not yet valid");
  }
}
