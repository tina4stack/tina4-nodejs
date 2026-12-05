/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/** Provider-neutral, configuration-first OpenID Connect SSO. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Router } from "./router.js";
import { Log } from "./logger.js";

export class SsoError extends Error {}

/**
 * The provider's discovery document could not be fetched (network, HTTP or a
 * body that is not a JSON object). Not a configuration error: the SSO routes
 * answer 503 SSO_PROVIDER_UNAVAILABLE and the fetch is retried later.
 */
export class SsoProviderUnavailable extends SsoError {}

type Json = Record<string, any>;

/**
 * A whole number of seconds from 0 to the ceiling: option, else env, else default.
 * TINA4_SSO_CLOCK_SKEW (default 60, at most 300) is the leeway on ID-token exp/iat/nbf;
 * TINA4_SSO_JWKS_MAX_AGE (default 3600, at most 86400) is how long fetched signing
 * keys are trusted. Text must be plain ASCII digits.
 */
function seconds(value: unknown, name: string, fallback: number, ceiling: number): number {
  const raw = value ?? process.env[name] ?? fallback;
  // ASCII digits only, nothing around them: " 60" fails (ADR-0114 addendum).
  const parsed = typeof raw === "string" ? (/^[0-9]+$/.test(raw) ? Number(raw) : NaN) : raw;
  if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < 0 || parsed > ceiling) {
    throw new SsoError(`${name} must be a whole number of seconds from 0 to ${ceiling}`);
  }
  return parsed;
}

export { liveSessionIdentity } from "./ssoIdentity.js";
import { liveSessionIdentity } from "./ssoIdentity.js";

/** When the provider's access token lapses; 0 when it gave no lifetime (never "now"). */
function expiresAt(tokens: Json): number {
  const lifetime = Number(tokens.expires_in ?? 0);
  return lifetime > 0 ? Math.floor(Date.now() / 1000) + lifetime : 0;
}
type SessionLike = {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  regenerate(): string | null;
  destroy(): void;
};

export interface SsoOptions {
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  scopes?: string[];
  verify?: "introspection" | "jwks";
  postLogoutRedirectUri?: string;
  claimMap?: Record<string, string>;
  timeout?: number;
  /** Seconds of leeway on ID-token exp/iat/nbf (TINA4_SSO_CLOCK_SKEW, default 60). */
  clockSkew?: number;
  /** Seconds fetched signing keys are trusted before the key set is refetched (TINA4_SSO_JWKS_MAX_AGE, default 3600). */
  jwksMaxAge?: number;
}

export class Sso {
  static readonly PENDING_KEY = "_tina4_sso_pending";
  static readonly SESSION_KEY = "_tina4_sso";
  /**
   * Ceilings for the two time settings: a larger leeway would switch the ID
   * token's expiry check off, and keys trusted longer than a day would keep a
   * key the provider removed working long after it was withdrawn.
   */
  static readonly MAX_CLOCK_SKEW = 300;
  static readonly MAX_JWKS_MAX_AGE = 86400;
  /** After a failed discovery fetch the next one waits this long. */
  static readonly DISCOVERY_RETRY_SECONDS = 60;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUri: string;
  readonly scopes: string[];
  readonly verify: "introspection" | "jwks";
  readonly postLogoutRedirectUri?: string;
  readonly claimMap: Record<string, string>;
  readonly timeout: number;
  readonly clockSkew: number;
  readonly jwksMaxAge: number;
  private metadata: Json = {};
  /** When (performance.now(), ms) the last discovery failed, and with what. */
  private discoveryFailure: { at: number; error: SsoError } | null = null;
  /** ssoJwks.ts JwksVerifier, created on first use (typed structurally so nothing imports it eagerly). */
  private jwksVerifier: { verify(token: unknown, nonce?: string, signature?: boolean): Promise<Json> } | null = null;
  private static mountedRouters = new WeakSet<Router>();

  constructor(options: SsoOptions = {}) {
    this.issuer = (options.issuer ?? process.env.TINA4_SSO_ISSUER ?? "").replace(/\/$/, "");
    this.clientId = options.clientId ?? process.env.TINA4_SSO_CLIENT_ID ?? "";
    this.clientSecret = options.clientSecret ?? process.env.TINA4_SSO_CLIENT_SECRET;
    this.redirectUri = options.redirectUri ?? process.env.TINA4_SSO_REDIRECT_URI ?? "";
    this.scopes = options.scopes ?? this.jsonEnv("TINA4_SSO_SCOPES", ["openid", "profile", "email"]);
    this.verify = options.verify ?? (process.env.TINA4_SSO_VERIFY as any) ?? "introspection";
    this.postLogoutRedirectUri = options.postLogoutRedirectUri ?? process.env.TINA4_SSO_POST_LOGOUT_REDIRECT_URI;
    this.claimMap = options.claimMap ?? this.jsonEnv("TINA4_SSO_CLAIM_MAP", {});
    this.timeout = options.timeout ?? 10_000;
    this.clockSkew = seconds(options.clockSkew, "TINA4_SSO_CLOCK_SKEW", 60, Sso.MAX_CLOCK_SKEW);
    this.jwksMaxAge = seconds(options.jwksMaxAge, "TINA4_SSO_JWKS_MAX_AGE", 3600, Sso.MAX_JWKS_MAX_AGE);
    this.validateConfig();
  }

  static async fromIssuer(options: SsoOptions = {}): Promise<Sso> {
    const value = new Sso(options);
    await value.discover();
    return value;
  }

  static configured(): boolean {
    return ["TINA4_SSO_ISSUER", "TINA4_SSO_CLIENT_ID", "TINA4_SSO_REDIRECT_URI"]
      .every((key) => Boolean(process.env[key]));
  }

  private jsonEnv<T>(name: string, fallback: T): T {
    const raw = process.env[name];
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; }
    catch { throw new SsoError(`${name} must be valid JSON`); }
  }

  private static secureUrl(value: string, name: string): void {
    let url: URL;
    try { url = new URL(value); }
    catch { throw new SsoError(`${name} must be an absolute URL`); }
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
      throw new SsoError(`${name} must use HTTPS except on loopback`);
    }
  }

  private validateConfig(): void {
    if (!this.issuer || !this.clientId || !this.redirectUri) {
      throw new SsoError("TINA4_SSO_ISSUER, TINA4_SSO_CLIENT_ID and TINA4_SSO_REDIRECT_URI are required");
    }
    Sso.secureUrl(this.issuer, "issuer");
    Sso.secureUrl(this.redirectUri, "redirect URI");
    if (!["introspection", "jwks"].includes(this.verify)) throw new SsoError("TINA4_SSO_VERIFY must be introspection or jwks");
    if (this.verify === "introspection" && !this.clientSecret) throw new SsoError("introspection verification requires TINA4_SSO_CLIENT_SECRET");
    if (!Array.isArray(this.scopes) || !this.scopes.includes("openid")) throw new SsoError("TINA4_SSO_SCOPES must be a list containing openid");
  }

  private async requestJson(url: string, form?: Json, bearer?: string, basic = false): Promise<Json> {
    const headers: Record<string, string> = { Accept: "application/json" };
    let body: string | undefined;
    if (form) {
      const parameters = new URLSearchParams();
      for (const [key, value] of Object.entries(form)) parameters.set(key, String(value));
      body = parameters.toString();
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (basic) headers.Authorization = `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64")}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    try {
      const response = await fetch(url, { method: form ? "POST" : "GET", headers, body, signal: controller.signal });
      if (!response.ok) throw new SsoError("OIDC provider request failed");
      const result = await response.json();
      if (!result || typeof result !== "object" || Array.isArray(result)) throw new SsoError("OIDC provider returned a non-object response");
      return result as Json;
    } catch (error) {
      if (error instanceof SsoError) throw error;
      throw new SsoError("OIDC provider request failed");
    } finally { clearTimeout(timer); }
  }

  /**
   * The provider's validated discovery document, fetched on first use and cached.
   * A fetch that fails throws SsoProviderUnavailable; a document that is wrong
   * (another issuer, a missing or insecure endpoint) throws SsoError. Either way
   * the next fetch waits DISCOVERY_RETRY_SECONDS (force skips the wait).
   */
  async discover(force = false): Promise<Json> {
    if (Object.keys(this.metadata).length && !force) return { ...this.metadata };
    const failure = this.discoveryFailure;
    if (failure && !force && performance.now() - failure.at < Sso.DISCOVERY_RETRY_SECONDS * 1000) {
      const Kind = failure.error instanceof SsoProviderUnavailable ? SsoProviderUnavailable : SsoError;
      throw new Kind(failure.error.message);
    }
    let result: Json;
    try {
      result = await this.discoverDocument();
    } catch (error) {
      if (error instanceof SsoError) this.discoveryFailure = { at: performance.now(), error };
      throw error;
    }
    this.discoveryFailure = null;
    this.metadata = result;
    return { ...result };
  }

  /** Forget a failed discovery, so the next use fetches at once. */
  clearDiscoveryFailure(): void {
    this.discoveryFailure = null;
  }

  private async discoverDocument(): Promise<Json> {
    let result: Json;
    try {
      result = await this.requestJson(`${this.issuer}/.well-known/openid-configuration`);
    } catch (error) {
      if (error instanceof SsoError) throw new SsoProviderUnavailable("OIDC provider is unavailable");
      throw error;
    }
    if (result.issuer !== this.issuer) throw new SsoError("OIDC discovery issuer does not exactly match configuration");
    const required = ["authorization_endpoint", "token_endpoint"];
    required.push(this.verify === "introspection" ? "introspection_endpoint" : "jwks_uri");
    for (const key of required) {
      if (!result[key]) throw new SsoError(`OIDC discovery is missing ${key}`);
      Sso.secureUrl(result[key], key);
    }
    return result;
  }

  static safeReturn(value?: string): string {
    if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/";
    return [...value].some((char) => char.charCodeAt(0) < 32) ? "/" : value;
  }

  private session(value: any): SessionLike | null { return (value?.session ?? value) as SessionLike | null; }

  async login(requestOrSession: any, returnTo = "/"): Promise<string> {
    const session = this.session(requestOrSession);
    if (!session) throw new SsoError("SSO login requires a Tina4 Session");
    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const verifier = randomBytes(64).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    session.set(Sso.PENDING_KEY, { state, nonce, verifier, return_to: Sso.safeReturn(returnTo), created_at: Math.floor(Date.now() / 1000) });
    const metadata = await this.discover();
    const query = new URLSearchParams({
      client_id: this.clientId, redirect_uri: this.redirectUri, response_type: "code",
      scope: this.scopes.join(" "), state, nonce, code_challenge: challenge, code_challenge_method: "S256",
    });
    return `${metadata.authorization_endpoint}?${query}`;
  }

  private static equal(left: unknown, right: unknown): boolean {
    const a = Buffer.from(String(left ?? "")); const b = Buffer.from(String(right ?? ""));
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private async introspect(accessToken: string): Promise<Json> {
    const metadata = await this.discover();
    const result = await this.requestJson(metadata.introspection_endpoint, { token: accessToken, token_type_hint: "access_token" }, undefined, true);
    if (result.active !== true || result.iss !== this.issuer) throw new SsoError("OIDC access token is inactive or has the wrong issuer");
    const audience = result.aud ?? result.client_id;
    const valid = (Array.isArray(audience) ? audience.includes(this.clientId) : audience === this.clientId) || result.client_id === this.clientId;
    if (!valid) throw new SsoError("OIDC token audience mismatch");
    return result;
  }

  /**
   * The ID token's verified claims, in both modes (ADR-0114, ssoJwks.ts): iss,
   * aud/azp, exp, iat, sub and (at sign-in) the nonce. jwks mode also checks the
   * signature against the provider's JWKS; introspection mode leaves the signature
   * to TLS, as the token comes straight from the token endpoint (OIDC Core
   * 3.1.3.7). The verifier is imported on first use.
   */
  private async verifyIdToken(token: unknown, nonce?: string, signature = true): Promise<Json> {
    if (!this.jwksVerifier) {
      const { JwksVerifier } = await import("./ssoJwks.js");
      this.jwksVerifier = new JwksVerifier(this.issuer, this.clientId, this.clockSkew,
        async () => this.requestJson((await this.discover()).jwks_uri), this.jwksMaxAge);
    }
    return this.jwksVerifier.verify(token, nonce, signature);
  }

  /**
   * Merge UserInfo over verified claims, only for the same subject (OIDC Core 5.3.2).
   * Both modes: the subject is the ID token's (jwks) or the introspected one; an
   * introspection response without a sub (RFC 7662 makes it optional) takes UserInfo's.
   */
  private async withUserinfo(claims: Json, accessToken: string, metadata: Json): Promise<Json> {
    if (!metadata.userinfo_endpoint) return claims;
    const info = await this.requestJson(metadata.userinfo_endpoint, undefined, accessToken);
    if (claims.sub !== undefined && info.sub !== claims.sub) throw new SsoError("OIDC UserInfo subject does not match the verified token");
    return { ...claims, ...info };
  }

  /**
   * The introspected identity must be the ID token's subject (OIDC Core 3.1.3.7).
   * An introspection answer without a sub (RFC 7662 makes it optional) takes the
   * ID token's, so UserInfo is then checked against the verified subject.
   */
  private static introspectedSubject(claims: Json, idClaims: Json): Json {
    if (claims.sub === undefined || claims.sub === null) return { ...claims, sub: idClaims.sub };
    if (claims.sub !== idClaims.sub) throw new SsoError("OIDC ID token subject does not match the introspected token");
    return claims;
  }

  /** jwks mode: verify a returned ID token (no nonce) for the same subject, else keep the identity. */
  private async refreshedIdentity(stored: Json, tokens: Json, metadata: Json): Promise<Json> {
    if (!tokens.access_token) throw new SsoError("OIDC refresh response is incomplete");
    if (!tokens.id_token) return stored.identity;
    const claims = await this.verifyIdToken(tokens.id_token);
    if (this.normalize(claims).subject !== stored.identity?.subject) throw new SsoError("OIDC refreshed ID token subject changed");
    return this.normalize(await this.withUserinfo(claims, tokens.access_token, metadata));
  }

  private claim(claims: Json, configured: string | undefined, fallback: string): any {
    let value: any = claims;
    for (const part of (configured ?? fallback).split(".")) value = value && typeof value === "object" ? value[part] : undefined;
    return value;
  }

  private normalize(claims: Json): Json {
    const subject = this.claim(claims, this.claimMap.subject, "sub");
    const issuer = this.claim(claims, this.claimMap.issuer, "iss") ?? this.issuer;
    if (!subject || issuer !== this.issuer) throw new SsoError("OIDC identity is missing a valid issuer or subject");
    const roles = [...(this.claim(claims, this.claimMap.roles, "realm_access.roles") ?? []), ...(claims.resource_access?.[this.clientId]?.roles ?? [])];
    const groups = this.claim(claims, this.claimMap.groups, "groups") ?? [];
    return {
      issuer, subject,
      username: this.claim(claims, this.claimMap.username, "preferred_username") ?? null,
      email: this.claim(claims, this.claimMap.email, "email") ?? null,
      name: this.claim(claims, this.claimMap.name, "name") ?? null,
      roles: [...new Set(roles.map(String))].sort(), groups: [...new Set(groups.map(String))].sort(),
    };
  }

  async callback(requestOrSession: any, query?: Json): Promise<{ identity: Json; return_to: string }> {
    const session = this.session(requestOrSession);
    const values = query ?? requestOrSession?.query ?? {};
    const pending = session?.get(Sso.PENDING_KEY) as Json | undefined;
    // Compare first, consume after: a callback with a wrong state is refused and
    // leaves the sign-in in progress alone; only the matching one uses it up.
    if (!pending || !values.code || !Sso.equal(values.state, pending.state)) throw new SsoError("OIDC callback state is invalid or already consumed");
    session!.delete(Sso.PENDING_KEY);
    if (Math.floor(Date.now() / 1000) - Number(pending.created_at ?? 0) > 600) throw new SsoError("OIDC callback state has expired");
    const metadata = await this.discover();
    const tokens = await this.requestJson(metadata.token_endpoint, {
      grant_type: "authorization_code", code: values.code, redirect_uri: this.redirectUri,
      client_id: this.clientId, code_verifier: pending.verifier,
    }, undefined, Boolean(this.clientSecret));
    if (!tokens.access_token || !tokens.id_token) throw new SsoError("OIDC token response is incomplete");
    let claims = await this.verifyIdToken(tokens.id_token, String(pending.nonce ?? ""), this.verify === "jwks");
    if (this.verify === "introspection") claims = Sso.introspectedSubject(await this.introspect(tokens.access_token), claims);
    claims = await this.withUserinfo(claims, tokens.access_token, metadata);
    const identity = this.normalize(claims);
    session!.regenerate();
    session!.set(Sso.SESSION_KEY, {
      version: 1, identity, access_token: tokens.access_token, refresh_token: tokens.refresh_token,
      id_token: tokens.id_token, expires_at: expiresAt(tokens),
    });
    return { identity, return_to: Sso.safeReturn(pending.return_to) };
  }

  identity(requestOrSession: any): Json | null {
    const identity = liveSessionIdentity(this.session(requestOrSession)?.get(Sso.SESSION_KEY));
    if (identity && requestOrSession?.session) requestOrSession.user = identity;
    return identity;
  }

  async refresh(requestOrSession: any): Promise<Json> {
    const session = this.session(requestOrSession);
    const stored = session?.get(Sso.SESSION_KEY) as Json | undefined;
    if (!stored?.refresh_token) { session?.delete(Sso.SESSION_KEY); throw new SsoError("OIDC session cannot be refreshed"); }
    try {
      const metadata = await this.discover();
      const tokens = await this.requestJson(metadata.token_endpoint, {
        grant_type: "refresh_token", refresh_token: stored.refresh_token, client_id: this.clientId,
      }, undefined, Boolean(this.clientSecret));
      let identity: Json;
      if (this.verify === "jwks") {
        identity = await this.refreshedIdentity(stored, tokens, metadata);
      } else {
        let claims = await this.introspect(tokens.access_token);
        if (tokens.id_token) claims = Sso.introspectedSubject(claims, await this.verifyIdToken(tokens.id_token, undefined, false));
        identity = this.normalize(await this.withUserinfo(claims, tokens.access_token, metadata));
      }
      session!.set(Sso.SESSION_KEY, { ...stored, identity, access_token: tokens.access_token,
        refresh_token: tokens.refresh_token ?? stored.refresh_token, id_token: tokens.id_token ?? stored.id_token,
        expires_at: expiresAt(tokens) });
      return identity;
    } catch (error) { session?.delete(Sso.SESSION_KEY); throw error; }
  }

  /**
   * End the local session, whatever state the SSO identity is in, then hand off.
   * The session (and the provider tokens in it) is destroyed first and always.
   * The provider is told an ABSOLUTE return address: TINA4_SSO_POST_LOGOUT_REDIRECT_URI
   * when set, else the safe local path on the redirect URI's origin.
   */
  async logout(requestOrSession: any, returnTo = "/"): Promise<string> {
    const session = this.session(requestOrSession);
    const stored = session?.get(Sso.SESSION_KEY) as Json | undefined;
    session?.destroy();
    const local = Sso.safeReturn(returnTo);
    let endpoint: string | undefined;
    try { endpoint = (await this.discover()).end_session_endpoint; }
    catch (error) { if (!(error instanceof SsoError)) throw error; }
    if (!endpoint) return this.postLogoutRedirectUri ?? local;
    const target = this.postLogoutRedirectUri ?? `${new URL(this.redirectUri).origin}${local}`;
    const params = new URLSearchParams({ post_logout_redirect_uri: target, client_id: this.clientId });
    if (stored?.id_token) params.set("id_token_hint", stored.id_token);
    return `${endpoint}?${params}`;
  }

  static async mountConfigured(router: Router): Promise<boolean> {
    if (Sso.mountedRouters.has(router) || !Sso.configured()) return false;
    const owned = new Set(["GET /auth/login", "GET /auth/callback", "POST /auth/logout"]);
    const collisions = router.getRoutes()
      .map((route) => `${route.method} ${route.pattern}`)
      .filter((route) => owned.has(route));
    if (collisions.length) throw new SsoError(`SSO route collision: ${collisions.join(", ")}`);
    // Configuration errors fail here. Discovery is tried once: a wrong document
    // stops the start-up, but a provider that cannot be reached only logs a
    // warning - the application serves, ordinary routes never need the
    // provider, and the SSO routes fetch discovery when they are first used.
    const sso = new Sso();
    try {
      await sso.discover();
    } catch (error) {
      if (!(error instanceof SsoProviderUnavailable)) throw error;
      sso.clearDiscoveryFailure();
      Log.warning("SSO: the identity provider could not be reached at start-up; serving anyway, "
        + "and the SSO routes will fetch its discovery document when first used");
    }
    const unavailable = (res: any) => res.error("SSO_PROVIDER_UNAVAILABLE", "The identity provider could not be reached", 503);
    router.get("/auth/login", async (req, res) => {
      try { return res.redirect(await sso.login(req, (req.query as any)?.return_to ?? "/")); }
      catch (error) {
        if (error instanceof SsoProviderUnavailable) return unavailable(res);
        throw error;
      }
    });
    router.get("/auth/callback", async (req, res) => {
      try { return res.redirect((await sso.callback(req)).return_to); }
      catch (error) {
        if (error instanceof SsoProviderUnavailable) return unavailable(res);
        const message = error instanceof SsoError ? error.message : "OIDC callback failed";
        return res.error("SSO_CALLBACK_FAILED", message, 400);
      }
    });
    // Public on purpose: signing out must work once the provider's token lifetime
    // has passed, which is exactly when the gate stops counting the identity.
    router.post("/auth/logout", async (req, res) => res.redirect(await sso.logout(req, (req.query as any)?.return_to ?? "/"))).noAuth();
    Sso.mountedRouters.add(router);
    return true;
  }
}

export { Sso as SSO };
