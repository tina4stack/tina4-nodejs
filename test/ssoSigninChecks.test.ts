/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * SSO sign-in, identity choice and sign-out, through the mounted /auth routes.
 *
 * NO DOUBLES: a real OpenID provider (discovery, JWKS, token, introspection,
 * UserInfo and end-session) runs on a loopback socket inside this file, its RSA
 * keys are generated here, every ID token carries a real signature, and every
 * request goes through TestClient into the real dispatch pipeline, auth gate and
 * file Session.
 *
 * Run with: npx tsx test/ssoSigninChecks.test.ts
 */
import { generateKeyPairSync, sign as rsaSign, type KeyObject } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Router, Sso, TestClient, getToken } from "../packages/core/src/index.ts";
import type { TestResponse } from "../packages/core/src/index.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

const CLIENT_ID = "client-1";
const SUBJECT = "subject-1";
const b64 = (raw: Buffer | string): string => Buffer.from(raw).toString("base64url");

const keys: Record<string, { privateKey: KeyObject; jwk: Record<string, unknown> }> = {};
for (const kid of ["k1", "k2"]) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const exported = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  keys[kid] = { privateKey, jwk: { kty: "RSA", kid, use: "sig", alg: "RS256", n: exported.n, e: exported.e } };
}

// ── a real OpenID provider on a loopback socket ──────────────────────────────
const provider = {
  issuer: "",
  published: [keys.k1!.jwk],
  jwksFetches: 0,
  idToken: "",
  expiresIn: 3600 as number | null,
  refreshToken: "RT-SECRET-1",
};
const idp = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    const path = (req.url ?? "").split("?")[0];
    const base = provider.issuer;
    let answer: unknown;
    if (path === "/.well-known/openid-configuration") {
      answer = {
        issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
        introspection_endpoint: `${base}/introspect`, userinfo_endpoint: `${base}/userinfo`,
        jwks_uri: `${base}/jwks`, end_session_endpoint: `${base}/logout`,
      };
    } else if (path === "/jwks") {
      provider.jwksFetches++;
      answer = { keys: provider.published };
    } else if (path === "/userinfo") {
      answer = { sub: SUBJECT, email: "ada@example.test" };
    } else if (path === "/introspect") {
      answer = { active: true, iss: base, client_id: CLIENT_ID, sub: SUBJECT, preferred_username: "ada" };
    } else if (path === "/token") {
      const tokens: Record<string, unknown> = { access_token: "AT-1", refresh_token: provider.refreshToken, token_type: "Bearer", id_token: provider.idToken };
      if (provider.expiresIn !== null) tokens.expires_in = provider.expiresIn;
      answer = tokens;
    }
    res.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer ?? {}));
  });
});
await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
provider.issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;

function claims(nonce: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  const all: Record<string, unknown> = { iss: provider.issuer, aud: CLIENT_ID, sub: SUBJECT, exp: now + 300, iat: now, nonce, ...overrides };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== null));
}

function signToken(payload: Record<string, unknown>, key = "k1", kid = "k1", alg = "RS256"): string {
  const input = `${b64(JSON.stringify({ alg, typ: "JWT", kid }))}.${b64(JSON.stringify(payload))}`;
  const signature = alg === "RS256" ? rsaSign("sha256", Buffer.from(input), keys[key]!.privateKey) : Buffer.alloc(0);
  return `${input}.${b64(signature)}`;
}

// ── the app: SSO mounted from configuration, plus one secured route ──────────
const sessionDir = mkdtempSync(join(tmpdir(), "tina4-sso-signin-"));
for (const name of ["TINA4_SSO_VERIFY", "TINA4_SSO_POST_LOGOUT_REDIRECT_URI", "TINA4_SSO_CLOCK_SKEW",
  "TINA4_SSO_SCOPES", "TINA4_SSO_CLAIM_MAP", "TINA4_API_KEY", "TINA4_CSRF"]) delete process.env[name];
process.env.TINA4_SECRET = "k".repeat(48);
process.env.TINA4_SESSION_PATH = sessionDir;
process.env.TINA4_SSO_ISSUER = provider.issuer;
process.env.TINA4_SSO_CLIENT_ID = CLIENT_ID;
process.env.TINA4_SSO_CLIENT_SECRET = "s3cret";
process.env.TINA4_SSO_REDIRECT_URI = "http://127.0.0.1:7145/auth/callback";

const router = new Router();
router.get("/me", async (req, res) => res.json({ user: (req as any).user ?? null })).secure();
await Sso.mountConfigured(router);
const client = new TestClient(router);

type Cookie = Record<string, string>;
function cookieOf(response: TestResponse, old: Cookie = {}): Cookie {
  const line = response.getHeaderList("set-cookie").find((value) => value.startsWith("tina4_session="));
  return line ? { cookie: line.split(";")[0]! } : old;
}

async function start(): Promise<[Cookie, string, string]> {
  const response = await client.get("/auth/login");
  const query = new URL(response.headers.location!).searchParams;
  return [cookieOf(response), query.get("state")!, query.get("nonce")!];
}

async function signIn(token?: (nonce: string) => string): Promise<[TestResponse, Cookie]> {
  const [cookie, state, nonce] = await start();
  provider.idToken = token ? token(nonce) : signToken(claims(nonce));
  const response = await client.get(`/auth/callback?code=abc&state=${state}`, { headers: cookie });
  return [response, cookieOf(response, cookie)];
}

function storedRecords(marker: string): number {
  return readdirSync(sessionDir).filter((name) => {
    const file = join(sessionDir, name);
    return statSync(file).isFile() && readFileSync(file, "utf8").includes(marker);
  }).length;
}

const json = (response: TestResponse): any => response.json() ?? {};
const returnAddress = (response: TestResponse): string | null =>
  new URL(response.headers.location ?? "http://invalid/").searchParams.get("post_logout_redirect_uri");

console.log("=== SSO sign-in checks through the mounted routes ===\n");

try {
  // ── the ID token is verified in the default (introspection) mode ───────────
  {
    const [response, cookie] = await signIn();
    check("introspection mode accepts a properly signed id token", response.status === 302, `${response.status} ${response.body}`);
    check("introspection mode accepts a properly signed id token: /me", json(await client.get("/me", { headers: cookie })).user?.subject === SUBJECT);
  }

  const refused: Array<[string, (nonce: string) => string, string]> = [
    ["unsigned", (n) => signToken(claims(n), "k1", "k1", "none"), "algorithm is not allowed"],
    ["signed by an unpublished key", (n) => signToken(claims(n), "k2"), "signature is invalid"],
    ["from another issuer", (n) => signToken(claims(n, { iss: "https://issuer.invalid" })), "issuer mismatch"],
    ["for another audience", (n) => signToken(claims(n, { aud: "another-app" })), "audience mismatch"],
    ["for another authorized party", (n) => signToken(claims(n, { azp: "another-app" })), "authorized party"],
    ["long expired", (n) => signToken(claims(n, { exp: 1 })), "has expired"],
    ["issued in the future", (n) => signToken(claims(n, { iat: Math.floor(Date.now() / 1000) + 600 })), "issued in the future"],
    ["without iat", (n) => signToken(claims(n, { iat: null })), "iat is missing or invalid"],
    ["without a subject", (n) => signToken(claims(n, { sub: null })), "no subject"],
    ["for another subject", (n) => signToken(claims(n, { sub: "someone-else" })), "subject does not match"],
  ];
  for (const [label, make, error] of refused) {
    const [response, cookie] = await signIn(make);
    check(`introspection mode refuses an id token ${label}`,
      response.status === 400 && String(json(response).message ?? "").includes(error), `${response.status} ${response.body}`);
    check(`introspection mode refuses an id token ${label}: no identity`, (await client.get("/me", { headers: cookie })).status === 401);
  }

  // ── the callback state ─────────────────────────────────────────────────────
  {
    const [cookie, state, nonce] = await start();
    provider.idToken = signToken(claims(nonce));
    const wrong = await client.get("/auth/callback?code=abc&state=wrong-state", { headers: cookie });
    const right = await client.get(`/auth/callback?code=abc&state=${state}`, { headers: cookie });
    const again = await client.get(`/auth/callback?code=abc&state=${state}`, { headers: cookieOf(right, cookie) });
    check("a wrong state leaves the pending sign-in in place",
      wrong.status === 400 && right.status === 302, `wrong=${wrong.status} right=${right.status} ${right.body}`);
    check("a matching state is still single-use", again.status === 400, `${again.status}`);
  }

  for (const state of ["caf%C3%A9", "%00", "a".repeat(5000)]) {
    const [cookie] = await start();
    const response = await client.get(`/auth/callback?code=abc&state=${state}`, { headers: cookie });
    check(`an unusual state (${state.slice(0, 12)}) is refused with 400`,
      response.status === 400 && json(response).code === "SSO_CALLBACK_FAILED", `${response.status} ${response.body.slice(0, 120)}`);
  }

  // ── a token and a live SSO session on one request: the token decides ───────
  {
    const [, cookie] = await signIn();
    const other = getToken({ sub: "someone-else" });
    const me = await client.get("/me", { headers: { ...cookie, authorization: `Bearer ${other}` } });
    check("a valid token decides the identity over a live SSO session",
      me.status === 200 && json(me).user?.sub === "someone-else" && !("subject" in (json(me).user ?? {})), `${me.status} ${me.body}`);
  }

  // ── sign-out ───────────────────────────────────────────────────────────────
  {
    const [, cookie] = await signIn();
    const response = await client.post("/auth/logout", { json: {}, headers: cookie });
    check("sign-out sends the provider an absolute return address",
      response.status === 302 && returnAddress(response) === "http://127.0.0.1:7145/", `${response.status} ${response.headers.location}`);
  }
  {
    const [, cookie] = await signIn();
    const response = await client.post("/auth/logout?return_to=/bye", { json: {}, headers: cookie });
    check("the sign-out return address keeps the local path",
      returnAddress(response) === "http://127.0.0.1:7145/bye", `${response.headers.location}`);
  }
  {
    provider.expiresIn = 1;
    provider.refreshToken = "RT-SECRET-EXPIRY";
    const [response, cookie] = await signIn();
    provider.expiresIn = 3600;
    provider.refreshToken = "RT-SECRET-1";
    const live = (await client.get("/me", { headers: cookie })).status;
    const before = storedRecords("RT-SECRET-EXPIRY");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const expired = (await client.get("/me", { headers: cookie })).status;
    const logout = await client.post("/auth/logout", { json: {}, headers: cookie });
    check("sign-out works after the provider token lifetime",
      response.status === 302 && live === 200 && expired === 401 && logout.status === 302,
      `signin=${response.status} live=${live} expired=${expired} logout=${logout.status}`);
    check("sign-out clears the provider's tokens from the session store", before === 1 && storedRecords("RT-SECRET-EXPIRY") === 0,
      `before=${before} after=${storedRecords("RT-SECRET-EXPIRY")}`);
  }
  {
    const response = await client.post("/auth/logout", { json: {} });
    check("sign-out without a session still answers", response.status === 302, `${response.status}`);
  }
  {
    provider.jwksFetches = 0;
    // Last on purpose: the mounted Sso keeps its key cache, so the rotation runs after
    // every other case has signed with k1.
    provider.published = [keys.k2!.jwk];
    const [first] = await signIn((n) => signToken(claims(n), "k2", "k2"));
    const afterRotation = provider.jwksFetches;
    const [second] = await signIn((n) => signToken(claims(n), "k2", "k2"));
    check("introspection mode refetches the key set for an unknown kid",
      first.status === 302 && afterRotation === 1, `${first.status} fetches=${afterRotation} ${first.body}`);
    check("introspection mode serves a known kid from the cache",
      second.status === 302 && provider.jwksFetches === afterRotation, `fetches=${provider.jwksFetches}`);
  }
} finally {
  idp.close();
  rmSync(sessionDir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
