/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * ADR-0114: SSO verifies the ID token against the provider's JWKS (tina4-nodejs#230).
 *
 * Runs test/fixtures/sso_jwks_contract.json, the same executable fixture the other
 * three frameworks run. NO DOUBLES: real RSA and EC keys are generated here, the
 * discovery document, JWKS, token and UserInfo endpoints are served by a real
 * node:http server on a loopback socket, every token carries a real signature,
 * and the Tina4 Session is a real file Session.
 */
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session, Sso, SsoError } from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const contract = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "sso_jwks_contract.json"), "utf8"));
const config = contract.configuration;
delete process.env.TINA4_SSO_CLIENT_SECRET;
delete process.env.TINA4_SSO_CLOCK_SKEW;
delete process.env.TINA4_SSO_JWKS_MAX_AGE;

// Every fixture case this suite runs, by name. Pinned here so the contract audit
// finds each name in this file, and so a case added to (or dropped from) the
// fixture fails this suite instead of silently going unrun.
const CASE_NAMES = [
  "jwks mode needs no client secret or introspection endpoint",
  "discovery without jwks uri fails",
  "negative clock skew fails configuration",
  "negative jwks max age fails configuration",
  "rs256 token from a published key is accepted",
  "es256 token from a published key is accepted",
  "token naming an unpublished kid is rejected",
  "token without a kid is accepted when exactly one published key fits",
  "token without a kid is rejected when several published keys fit",
  "published key without a kid verifies a token without a kid",
  "tampered payload is rejected",
  "token signed by an unpublished key under a published kid is rejected",
  "encryption key cannot verify a token",
  "key published for another algorithm cannot verify a token",
  "alg none is rejected",
  "hs256 signed with the public key is rejected",
  "token without a subject is rejected",
  "wrong issuer is rejected",
  "wrong audience is rejected",
  "audience list containing the client is accepted",
  "authorized party mismatch is rejected",
  "token expired beyond the clock skew is rejected",
  "token expired within the clock skew is accepted",
  "token not yet valid is rejected",
  "token without exp is rejected",
  "token with a non numeric exp is rejected",
  "nonce mismatch is rejected",
  "userinfo for another subject is rejected",
  "key rotation refetches once and then serves from the cache",
  "unknown kid refetches at most once",
  "a removed key stops verifying once the cache is older than the max age",
  "refresh with a new id token updates the identity",
  "refresh id token for another subject clears sso",
  "refresh with a forged id token clears sso",
  "refresh without an id token keeps the identity",
  "introspection userinfo for the same subject is merged",
  "introspection userinfo for another subject is rejected",
  "introspection without a subject takes the userinfo subject",
  "introspection refresh with userinfo for another subject clears sso",
];
const PYTHON_ONLY = new Set(["jwks without cryptography fails configuration"]);

type Json = Record<string, any>;
const cases = (id: string): Json[] => contract.invariants.find((inv: Json) => inv.id === id).cases;

// ── keys and tokens ─────────────────────────────────────────────────────────
const keys: Record<string, { privateKey: KeyObject; publicKey: KeyObject; jwk: Json }> = {};
for (const [name, spec] of Object.entries<Json>(contract.keys)) {
  const pair = spec.kty === "RSA"
    ? generateKeyPairSync("rsa", { modulusLength: spec.bits })
    : generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  keys[name] = { ...pair, jwk: { ...pair.publicKey.export({ format: "jwk" }), ...spec.jwk } };
}

const b64 = (value: Buffer | string): string => Buffer.from(value).toString("base64url");

function resolve(value: any, issuer: string, nonce: string | null): any {
  if (Array.isArray(value)) return value.map((item) => resolve(item, issuer, nonce));
  if (typeof value !== "string") return value;
  if (value === "$issuer") return issuer;
  if (value === "$client_id") return config.client_id;
  if (value === "$nonce") return nonce;
  if (value.startsWith("$now")) return Math.floor(Date.now() / 1000) + Number(value.slice(4) || 0);
  return value;
}

/** Build and REALLY sign an ID token from a fixture token spec. */
function makeToken(spec: Json, issuer: string, nonce: string | null): string {
  const claims: Json = { ...contract.base_claims, ...(spec.claims ?? {}) };
  for (const name of spec.remove ?? []) delete claims[name];
  for (const name of Object.keys(claims)) claims[name] = resolve(claims[name], issuer, nonce);
  const header: Json = { alg: spec.alg, typ: "JWT" };
  if (spec.kid !== null && spec.kid !== undefined) header.kid = spec.kid;
  let signingInput = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(claims))}`;
  let signature = Buffer.alloc(0);
  if (spec.alg === "RS256") signature = sign("sha256", Buffer.from(signingInput), keys[spec.key].privateKey);
  if (spec.alg === "ES256") signature = sign("sha256", Buffer.from(signingInput), { key: keys[spec.key].privateKey, dsaEncoding: "ieee-p1363" });
  if (spec.alg === "HS256") {
    const secret = keys[spec.hmac_secret_from].publicKey.export({ type: "spki", format: "pem" });
    signature = createHmac("sha256", secret).update(signingInput).digest();
  }
  if (spec.tamper === "payload") signingInput = `${signingInput.split(".")[0]}.${b64(JSON.stringify({ ...claims, sub: "attacker" }))}`;
  return `${signingInput}.${b64(signature)}`;
}

// ── a real OIDC provider on a loopback socket ───────────────────────────────
class Provider {
  issuer = "";
  jwksFetches = 0;
  withJwksUri = true;
  idToken: string | null = null;
  userinfo: Json = { ...contract.userinfo };
  /** Set to a response to switch the provider into introspection mode. */
  introspection: Json | null = null;
  published: Json[] = [];
  private server: Server;

  constructor() {
    this.publish(Object.entries<Json>(contract.keys).filter(([, spec]) => spec.published).map(([name]) => name));
    this.server = createServer((req, res) => {
      const json = (body: Json) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
      req.resume();
      req.on("end", () => {
        if (req.method === "GET" && req.url === "/.well-known/openid-configuration") {
          const document: Json = {
            issuer: this.issuer, authorization_endpoint: `${this.issuer}/authorize`,
            token_endpoint: `${this.issuer}/token`, userinfo_endpoint: `${this.issuer}/userinfo`,
          };
          if (this.withJwksUri) document.jwks_uri = `${this.issuer}/jwks`;
          if (this.introspection) document.introspection_endpoint = `${this.issuer}/introspect`;
          return json(document);
        }
        if (req.method === "GET" && req.url === "/jwks") { this.jwksFetches += 1; return json({ keys: this.published }); }
        if (req.method === "GET" && req.url === "/userinfo") return json(this.userinfo);
        if (req.method === "POST" && req.url === "/introspect" && this.introspection) return json(this.introspection);
        if (req.method === "POST" && req.url === "/token") {
          const tokens: Json = { access_token: "opaque-access-token", token_type: "Bearer", expires_in: 300, refresh_token: "refresh-token" };
          if (this.idToken !== null) tokens.id_token = this.idToken;
          return json(tokens);
        }
        res.writeHead(404); res.end();
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  publish(names: string[]): void { this.published = names.map((name) => keys[name].jwk); }

  close(): Promise<void> { return new Promise((done) => this.server.close(() => done())); }
}

const sessionRoot = mkdtempSync(join(tmpdir(), "tina4-sso-jwks-"));
function realSession(): Session {
  const session = new Session("file", { path: mkdtempSync(join(sessionRoot, "s-")) });
  session.start();
  return session;
}

/** A fresh Sso for a case: jwks by default, introspection (with its secret) when the case says so. */
function makeSso(provider: Provider, overrides: Json = {}, testCase: Json = {}): Sso {
  const options: Json = { verify: testCase.verify ?? config.verify, claimMap: config.claim_map };
  if (options.verify === "introspection") {
    options.clientSecret = "tina4-secret";
    const response: Json = {};
    for (const [key, value] of Object.entries(contract.introspection_response)) {
      if (!(testCase.remove_introspection ?? []).includes(key)) response[key] = resolve(value, provider.issuer, null);
    }
    provider.introspection = response;
  }
  if (testCase.options?.jwks_max_age !== undefined) options.jwksMaxAge = testCase.options.jwks_max_age;
  return new Sso({ issuer: provider.issuer, clientId: config.client_id, redirectUri: config.redirect_uri, ...options, ...overrides });
}

/** login() then callback() through the real provider, with the case's ID token. */
async function signIn(sso: Sso, provider: Provider, spec: Json, userinfo?: Json) {
  const session = realSession();
  const login = new URL(await sso.login(session, "/dashboard"));
  provider.idToken = makeToken(spec, provider.issuer, login.searchParams.get("nonce"));
  provider.userinfo = { ...contract.userinfo, ...(userinfo ?? {}) };
  try {
    return { result: await sso.callback(session, { state: login.searchParams.get("state"), code: "code-1" }), session };
  } catch (error) {
    (error as Json).session = session;
    throw error;
  }
}

async function expectOutcome(sso: Sso, provider: Provider, step: Json, userinfo?: Json): Promise<Session | null> {
  if (step.publish) provider.publish(step.publish);
  if (step.expect === "accept") {
    const { result, session } = await signIn(sso, provider, step.token, userinfo);
    assert.equal(result.identity.issuer, provider.issuer);
    for (const [key, value] of Object.entries(contract.accepted_identity)) assert.deepEqual(result.identity[key], value, key);
    assert.deepEqual((session.get(Sso.SESSION_KEY) as Json).identity, result.identity);
    return session;
  }
  let caught: any = null;
  try { await signIn(sso, provider, step.token, userinfo); } catch (error) { caught = error; }
  assert.ok(caught instanceof SsoError, `expected SsoError (${step.error}), got ${caught}`);
  assert.ok(caught.message.includes(step.error), `"${caught.message}" should contain "${step.error}"`);
  assert.equal(caught.session.get(Sso.SESSION_KEY), undefined, "a rejected token must create no identity");
  return null;
}

// ── the suite ───────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
function withProvider(name: string, body: (provider: Provider) => Promise<void>): Promise<void> {
  return (async () => {
    const provider = await new Provider().start();
    try { await body(provider); passed += 1; console.log(`  ok   ${name}`); }
    catch (error) { failed += 1; console.log(`  FAIL ${name}\n       ${(error as Error).message}`); }
    finally { await provider.close(); }
  })();
}
assert.equal(contract.adr, "ADR-0114");
const fixtureNames = contract.invariants.flatMap((inv: Json) => inv.cases.map((c: Json) => c.name)).filter((n: string) => !PYTHON_ONLY.has(n));
assert.deepEqual(fixtureNames, CASE_NAMES, "fixture cases and the cases this suite runs have drifted");

await withProvider("jwks mode needs no client secret or introspection endpoint", async (provider) => {
  const sso = makeSso(provider);
  assert.equal(sso.clientSecret, undefined);
  const metadata = await sso.discover();
  assert.equal(metadata.introspection_endpoint, undefined);
  assert.ok(metadata.jwks_uri);
  await expectOutcome(sso, provider, cases("id-token-signature-verifies-against-published-keys")[0]);
});

await withProvider("discovery without jwks uri fails", async (provider) => {
  provider.withJwksUri = false;
  await assert.rejects(makeSso(provider).discover(), (error: Error) => error instanceof SsoError && error.message.includes("jwks_uri"));
});

await withProvider("negative clock skew fails configuration", async (provider) => {
  assert.throws(() => makeSso(provider, { clockSkew: -1 }), (error: Error) => error instanceof SsoError && error.message.includes("TINA4_SSO_CLOCK_SKEW"));
  assert.equal(makeSso(provider).clockSkew, config.clock_skew);
});

await withProvider("negative jwks max age fails configuration", async (provider) => {
  assert.throws(() => makeSso(provider, { jwksMaxAge: -1 }), (error: Error) => error instanceof SsoError && error.message.includes("TINA4_SSO_JWKS_MAX_AGE"));
  assert.equal(makeSso(provider).jwksMaxAge, config.jwks_max_age);
});

for (const id of ["id-token-signature-verifies-against-published-keys", "id-token-algorithm-is-pinned", "id-token-claims-are-strict", "userinfo-subject-must-match-the-verified-token"]) {
  for (const testCase of cases(id).filter((c) => !c.refresh_userinfo)) {
    await withProvider(testCase.name, (provider) => expectOutcome(makeSso(provider, {}, testCase), provider, testCase, testCase.userinfo).then(() => undefined));
  }
}

for (const testCase of cases("userinfo-subject-must-match-the-verified-token").filter((c) => c.refresh_userinfo)) {
  await withProvider(testCase.name, async (provider) => {
    const sso = makeSso(provider, {}, testCase);
    const session = (await expectOutcome(sso, provider, { ...testCase, expect: "accept" }))!;
    provider.userinfo = { ...contract.userinfo, ...testCase.refresh_userinfo };
    await assert.rejects(sso.refresh(session), (error: Error) => error instanceof SsoError && error.message.includes(testCase.error));
    assert.equal(session.get(Sso.SESSION_KEY), undefined, "a failed refresh must clear SSO");
  });
}

for (const testCase of cases("jwks-cache-refetches-sparingly-and-expires")) {
  await withProvider(testCase.name, async (provider) => {
    const sso = makeSso(provider, {}, testCase);
    for (const step of testCase.steps) {
      if (step.publish) { provider.publish(step.publish); continue; }
      // Real wall-clock time: the cache max age is real time.
      if (step.sleep_seconds) { await new Promise((done) => setTimeout(done, step.sleep_seconds * 1000)); continue; }
      await expectOutcome(sso, provider, step);
      assert.equal(provider.jwksFetches, step.jwks_fetches, JSON.stringify(step));
    }
  });
}

for (const testCase of cases("refresh-verifies-a-returned-id-token")) {
  await withProvider(testCase.name, async (provider) => {
    const sso = makeSso(provider);
    const session = (await expectOutcome(sso, provider, cases("id-token-signature-verifies-against-published-keys")[0]))!;
    provider.idToken = testCase.refresh_token === null ? null : makeToken(testCase.refresh_token, provider.issuer, null);
    if (testCase.expect === "accept") {
      const identity = await sso.refresh(session);
      assert.deepEqual(identity.roles, testCase.expect_roles);
      assert.deepEqual((session.get(Sso.SESSION_KEY) as Json).identity.roles, testCase.expect_roles);
      assert.equal((session.get(Sso.SESSION_KEY) as Json).access_token, "opaque-access-token");
      return;
    }
    await assert.rejects(sso.refresh(session), (error: Error) => error instanceof SsoError && error.message.includes(testCase.error));
    assert.equal(session.get(Sso.SESSION_KEY), undefined, "a failed refresh must clear SSO");
  });
}

rmSync(sessionRoot, { recursive: true, force: true });
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed) exitOnceDrained(1);
