/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Unit tests for Auth module (JWT, password hashing, middleware).
 * Run with: npx tsx test/auth.test.ts
 *
 * No test doubles: the middleware cases send a real request through the real
 * front controller (TestClient over a real Router), with the middleware as the
 * route's own middleware. Every env var the file changes is put back at the end.
 */
import {
  getToken, validToken, getPayload,
  hashPassword, checkPassword,
  authMiddleware,
  refreshToken, authenticateRequest, validateApiKey,
} from "../packages/core/src/auth.ts";
import { expiredToken } from "./_expiredToken.ts";
import { generateKeyPairSync } from "node:crypto";
import type { Tina4Request, Tina4Response, Middleware } from "../packages/core/src/types.ts";
import { Router } from "../packages/core/src/router.ts";
import { TestClient } from "../packages/core/src/testClient.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let passed = 0;
let failed = 0;

function assert(label: string, condition: boolean) {
  if (condition) {
    passed++;
    console.log(`  \x1b[32mPASS\x1b[0m ${label}`);
  } else {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${label}`);
  }
}

const SECRET = "test-secret-key-for-jwt-01234567";
const ENV_KEYS = ["TINA4_SECRET", "TINA4_JWT_ALGORITHM", "TINA4_API_KEY"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.TINA4_SECRET = SECRET;

console.log("=== Auth Tests ===\n");

// ── JWT HS256 ─────────────────────────────────────────────────────

console.log("-- JWT HS256 --");

const token1 = getToken({ userId: 42, role: "admin" }, 3600);
assert("getToken returns a string", typeof token1 === "string");
assert("JWT has 3 parts", token1.split(".").length === 3);

assert("validToken returns true for valid token", validToken(token1) !== null);

// Use getPayload to access the payload
const payload1 = getPayload(token1);
assert("getPayload contains userId", payload1?.userId === 42);
assert("getPayload contains role", payload1?.role === "admin");
assert("getPayload contains iat", typeof payload1?.iat === "number");
assert("getPayload contains exp", typeof payload1?.exp === "number");

// Standard claims
const token2 = getToken({ sub: "user:1", iss: "tina4" });
assert("validToken returns true for token2", validToken(token2) !== null);
const payload2 = getPayload(token2);
assert("sub claim preserved", payload2?.sub === "user:1");
assert("iss claim preserved", payload2?.iss === "tina4");

// ── JWT Expiration ────────────────────────────────────────────────

console.log("\n-- JWT Expiration --");

const pastToken = expiredToken({ userId: 1 }); // already expired
assert("Expired token returns false", validToken(pastToken) === null);

// A lifetime of 0 means the configured default (60 minutes here), never a
// token with no exp claim; a negative lifetime falls back to the default too.
for (const lifetime of [0, -1]) {
  const t = getToken({ userId: 1 }, lifetime);
  assert(`Token with expiresIn=${lifetime} is valid`, validToken(t) !== null);
  const p = getPayload(t);
  assert(`Token with expiresIn=${lifetime} lives the default 60 minutes`, p !== null && (p.exp as number) - (p.iat as number) === 3600);
}

// expiresIn is in MINUTES (parity with Python/PHP/Ruby): exp == iat + expiresIn*60.
{
  const minutesToken = getToken({ userId: 1 }, 5); // 5 minutes
  const p = getPayload(minutesToken)!;
  assert("expiresIn=5 → exp is iat + 5*60 (minutes, not seconds)", (p.exp as number) - (p.iat as number) === 5 * 60);
}
{
  const defaultToken = getToken({ userId: 1 }); // default 60 minutes
  const p = getPayload(defaultToken)!;
  assert("default expiry is 60 minutes (exp == iat + 3600)", (p.exp as number) - (p.iat as number) === 60 * 60);
}
{
  // Back-compat: numeric 2nd positional arg is the expiry, now in minutes.
  const backCompat = getToken({ userId: 1 }, 30); // 30 minutes
  const p = getPayload(backCompat)!;
  assert("back-compat numeric expiry is minutes (30 → 1800s)", (p.exp as number) - (p.iat as number) === 30 * 60);
}

// ── JWT Invalid Signature ─────────────────────────────────────────

console.log("\n-- JWT Invalid Signature --");

// Test with wrong secret via env
const origSecret = process.env.TINA4_SECRET;
process.env.TINA4_SECRET = "wrong-secret-0123456789abcdef012";
assert("Wrong secret returns false", validToken(token1) === null);
process.env.TINA4_SECRET = origSecret;

const tamperedToken = token1.slice(0, -3) + "abc";
assert("Tampered token returns false", validToken(tamperedToken) === null);

assert("Malformed token returns false", validToken("not.a.jwt") === null);
assert("Empty string returns false", validToken("") === null);
assert("Two parts returns false", validToken("a.b") === null);

// ── JWT Decode (no verification) ──────────────────────────────────

console.log("\n-- JWT Decode --");

const decoded1 = getPayload(token1);
assert("getPayload returns payload", decoded1 !== null);
assert("getPayload contains userId", decoded1?.userId === 42);

const decodedExpired = getPayload(pastToken);
assert("getPayload ignores expiration", decodedExpired !== null);
assert("getPayload ignores bad signature", getPayload(tamperedToken) !== null);
assert("getPayload returns null for garbage", getPayload("xxx") === null);

// ── JWT RS256 ─────────────────────────────────────────────────────

console.log("\n-- JWT RS256 --");

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

// RS256: set secret/algorithm via env for getToken/validToken
process.env.TINA4_SECRET = privateKey;
process.env.TINA4_JWT_ALGORITHM = "RS256";
const rsaToken = getToken({ userId: 99 }, 3600);
assert("RS256 token generated", typeof rsaToken === "string");

process.env.TINA4_SECRET = publicKey;
assert("RS256 token verifies with public key", validToken(rsaToken) !== null);
const rsaPayload = getPayload(rsaToken);
assert("RS256 payload contains userId", rsaPayload?.userId === 99);

// HS256 cannot verify an RS256 token
process.env.TINA4_SECRET = SECRET;
process.env.TINA4_JWT_ALGORITHM = "HS256";
assert("RS256 token fails with HS256 verify", validToken(rsaToken) === null);

// Restore env
process.env.TINA4_SECRET = SECRET;
delete process.env.TINA4_JWT_ALGORITHM;

// ── Password Hashing ─────────────────────────────────────────────

console.log("\n-- Password Hashing --");

const hash1 = hashPassword("mypassword");
assert("hashPassword returns a string", typeof hash1 === "string");
assert("Hash has 4 $-separated parts", hash1.split("$").length === 4);
assert("Hash starts with pbkdf2_sha256$", hash1.startsWith("pbkdf2_sha256$"));

assert("checkPassword correct password", checkPassword("mypassword", hash1) === true);
assert("checkPassword wrong password", checkPassword("wrongpassword", hash1) === false);

// Custom salt
const hash2 = hashPassword("test", "abcdef1234567890");
assert("Custom salt is used", hash2.includes("abcdef1234567890"));
assert("Custom salt verifies", checkPassword("test", hash2) === true);

// Different hashes for same password (random salt)
const hash3 = hashPassword("same");
const hash4 = hashPassword("same");
assert("Different salts produce different hashes", hash3 !== hash4);
assert("Both verify correctly", checkPassword("same", hash3) && checkPassword("same", hash4));

// Edge cases
assert("Malformed hash returns false", checkPassword("test", "invalid") === false);
assert("Empty hash returns false", checkPassword("test", "") === false);

// ── Auth Middleware ───────────────────────────────────────────────

console.log("\n-- Auth Middleware --");

// authMiddleware reads secret from env (process.env.TINA4_SECRET already set to SECRET)
const mw = authMiddleware();

/**
 * Send one real POST through the front controller to a route whose own
 * middleware is `middleware`. The route is .noAuth() so the built-in gate
 * stands aside and the middleware alone decides. `ran` says whether it called
 * next() (the handler only runs then); `auth` is what the handler saw on
 * req.auth.
 */
async function throughMiddleware(middleware: Middleware, authHeader?: string) {
  const app = new Router();
  let ran = false;
  app.post("/guarded", async (req: Tina4Request, res: Tina4Response) => {
    ran = true;
    return res.json({ auth: (req as any).auth ?? null });
  }, [middleware]).noAuth();
  const response = await new TestClient(app).post("/guarded", authHeader ? { headers: { authorization: authHeader } } : undefined);
  const body = (response.json() ?? {}) as Record<string, any>;
  return { ran, status: response.status, body, auth: body.auth as Record<string, any> | null | undefined };
}

// Valid token
{
  const r = await throughMiddleware(mw, `Bearer ${getToken({ userId: 7 })}`);
  assert("Valid token calls next()", r.ran === true);
  assert("Valid token attaches auth to request", r.auth?.userId === 7);
  assert("Valid token does not send response", r.status === 200 && r.body.error === undefined);
}

// Expired token
{
  const r = await throughMiddleware(mw, `Bearer ${expiredToken({ userId: 1 })}`);
  assert("Expired token does not call next()", r.ran === false);
  assert("Expired token sends 401", r.status === 401 && r.body.error === "Unauthorized");
}

// Missing token
{
  const r = await throughMiddleware(mw);
  assert("Missing token does not call next()", r.ran === false);
  assert("Missing token sends 401", r.status === 401 && r.body.error === "Unauthorized");
}

// Invalid Bearer value
{
  const r = await throughMiddleware(mw, "Bearer garbage.token.here");
  assert("Invalid token does not call next()", r.ran === false);
  assert("Invalid token sends 401", r.status === 401 && r.body.error === "Unauthorized");
}

// ── Token Refresh ────────────────────────────────────────────────

console.log("\n-- Token Refresh --");

{
  const original = getToken({ userId: 42, role: "admin" }, 3600);
  const refreshed = refreshToken(original, 7200);
  assert("refreshToken returns a string", typeof refreshed === "string");
  assert("refreshed token is different from original", refreshed !== original);

  assert("refreshed token is valid", validToken(refreshed!) !== null);
  const refreshedPayload = getPayload(refreshed!);
  assert("refreshed token preserves userId", refreshedPayload?.userId === 42);
  assert("refreshed token preserves role", refreshedPayload?.role === "admin");
  assert("refreshed token has new iat", refreshedPayload?.iat !== undefined);
  // expiresIn is in MINUTES: 7200 minutes → exp == iat + 7200*60.
  assert("refreshed token expiry is in minutes (7200 → exp == iat + 432000)", (refreshedPayload!.exp as number) - (refreshedPayload!.iat as number) === 7200 * 60);
}

{
  // refreshToken default lifetime is 60 minutes.
  const original = getToken({ userId: 9 }, 5); // a live source token
  const refreshed = refreshToken(original);
  const p = getPayload(refreshed!)!;
  assert("refreshToken default expiry is 60 minutes (exp == iat + 3600)", (p.exp as number) - (p.iat as number) === 60 * 60);
}

{
  const expired = expiredToken({ userId: 1 });
  const refreshed = refreshToken(expired);
  assert("refreshToken returns null for expired token", refreshed === null);
}

{
  const refreshed = refreshToken("invalid.token.here");
  assert("refreshToken returns null for invalid token", refreshed === null);
}

{
  const refreshed = refreshToken("");
  assert("refreshToken returns null for empty string", refreshed === null);
}

// ── authenticateRequest ──────────────────────────────────────────

console.log("\n-- authenticateRequest --");

{
  const token = getToken({ userId: 99, scope: "read" });
  const payload = authenticateRequest(
    { authorization: `Bearer ${token}` },
  );
  assert("authenticateRequest returns payload", payload !== null);
  assert("authenticateRequest preserves userId", payload?.userId === 99);
  assert("authenticateRequest preserves scope", payload?.scope === "read");
}

{
  const payload = authenticateRequest({});
  assert("authenticateRequest returns null without header", payload === null);
}

{
  const payload = authenticateRequest({ authorization: "Basic abc123" });
  assert("authenticateRequest returns null for non-Bearer", payload === null);
}

{
  const expired = expiredToken({ userId: 1 });
  const payload = authenticateRequest(
    { authorization: `Bearer ${expired}` },
  );
  assert("authenticateRequest returns null for expired", payload === null);
}

{
  // Test case-insensitive Authorization header
  const token = getToken({ userId: 50 }, SECRET);
  const payload = authenticateRequest(
    { Authorization: `Bearer ${token}` },
    SECRET,
  );
  assert("authenticateRequest works with capital Authorization", payload !== null);
  assert("capital Authorization preserves userId", payload?.userId === 50);
}

// ── validateApiKey ───────────────────────────────────────────────

console.log("\n-- validateApiKey --");

{
  assert("matching keys return true", validateApiKey("my-api-key-123", "my-api-key-123") === true);
  assert("mismatched keys return false", validateApiKey("wrong-key", "correct-key") === false);
  assert("empty provided returns false", validateApiKey("", "correct-key") === false);
  assert("empty expected returns false", validateApiKey("some-key", "") === false);
  assert("both empty returns false", validateApiKey("", "") === false);
}

{
  // Test with env var
  const origKey = process.env.TINA4_API_KEY;
  process.env.TINA4_API_KEY = "env-secret-key";
  assert("validateApiKey uses env var when expected not provided", validateApiKey("env-secret-key") === true);
  assert("validateApiKey fails with wrong key vs env", validateApiKey("wrong") === false);
  if (origKey !== undefined) {
    process.env.TINA4_API_KEY = origKey;
  } else {
    delete process.env.TINA4_API_KEY;
  }
}

{
  const origKey = process.env.TINA4_API_KEY;
  delete process.env.TINA4_API_KEY;
  assert("validateApiKey returns false when no env and no expected", validateApiKey("some-key") === false);
  if (origKey !== undefined) process.env.TINA4_API_KEY = origKey;
}

// ── Auth Class Wrapper ───────────────────────────────────────────

console.log("\n-- Auth Class Wrapper --");

{
  const { Auth } = await import("../packages/core/src/auth.ts");

  // 1+2+3: getToken/validToken/getPayload round-trip — sign a token then verify
  // and decode it, proving all three do real work rather than merely existing.
  {
    const t = Auth.getToken({ userId: 5 });
    const v = Auth.validToken(t);
    assert("Auth.getToken+validToken round-trip: valid token verifies", v !== null);
    assert("Auth.validToken returns the signed payload (userId === 5)", v?.userId === 5);
    const gp = Auth.getPayload(t);
    assert("Auth.getPayload decodes the signed payload (userId === 5)", gp?.userId === 5);
  }

  // 2: validToken actually validates — an expired token and a non-JWT both fail.
  assert("Auth.validToken rejects an expired token (null)", Auth.validToken(expiredToken({ userId: 1 })) === null);
  assert("Auth.validToken rejects a non-JWT string (null)", Auth.validToken("not.a.jwt") === null);

  // 3: getPayload decodes multiple claims from a real token.
  {
    const t = Auth.getToken({ a: 1, b: "x" });
    const p = Auth.getPayload(t);
    assert("Auth.getPayload decodes claim a===1", p?.a === 1);
    assert("Auth.getPayload decodes claim b==='x'", p?.b === "x");
  }

  // 4+5: hashPassword/checkPassword round-trip — correct verifies, wrong rejects.
  {
    const hash = Auth.hashPassword("test123");
    assert("Auth.hashPassword+checkPassword round-trip: correct password verifies", Auth.checkPassword("test123", hash) === true);
    assert("Auth.checkPassword rejects a wrong password", Auth.checkPassword("wrong", hash) === false);
  }

  // 6: authMiddleware actually authorises — a valid Bearer token calls next()
  //    and attaches the decoded payload to req.auth.
  {
    const r = await throughMiddleware(Auth.authMiddleware(), `Bearer ${Auth.getToken({ userId: 3 })}`);
    assert("Auth.authMiddleware calls next() for a valid token", r.ran === true);
    assert("Auth.authMiddleware attaches decoded auth (userId === 3)", r.auth?.userId === 3);
    assert("Auth.authMiddleware does not send a response on success", r.status === 200 && r.body.error === undefined);
  }

  // 7: refreshToken re-issues a valid token preserving claims; rejects garbage.
  {
    const r = Auth.refreshToken(Auth.getToken({ userId: 8 }, 60));
    assert("Auth.refreshToken returns a re-signed valid token", r !== null && Auth.validToken(r) !== null);
    assert("Auth.refreshToken preserves userId === 8", Auth.getPayload(r!)?.userId === 8);
    assert("Auth.refreshToken returns null for an invalid token", Auth.refreshToken("bad") === null);
  }

  // 8: authenticateRequest extracts + validates a Bearer JWT from headers.
  {
    const payload = Auth.authenticateRequest({ authorization: `Bearer ${Auth.getToken({ userId: 9 })}` });
    assert("Auth.authenticateRequest validates a Bearer JWT (userId === 9)", payload?.userId === 9);
    assert("Auth.authenticateRequest returns null with no header", Auth.authenticateRequest({}) === null);
  }

  // 9: validateApiKey compares keys — match true, mismatch false.
  assert("Auth.validateApiKey returns true for matching keys", Auth.validateApiKey("k", "k") === true);
  assert("Auth.validateApiKey returns false for mismatched keys", Auth.validateApiKey("k", "x") === false);

  // Identity: the class methods ARE the standalone functions (not copies).
  assert("Auth.getToken matches standalone getToken", Auth.getToken === getToken);
  assert("Auth.validToken matches standalone validToken", Auth.validToken === validToken);
}

// ── JWT Edge Cases ───────────────────────────────────────────────

console.log("\n-- JWT Edge Cases --");

{
  // Large payload
  const largePayload: Record<string, unknown> = {};
  for (let i = 0; i < 50; i++) {
    largePayload[`key_${i}`] = `value_${i}_${"x".repeat(100)}`;
  }
  const largeToken = getToken(largePayload, SECRET);
  assert("large payload token is valid", validToken(largeToken) !== null);
  const largeParsed = getPayload(largeToken);
  assert("large payload round-trips", largeParsed?.key_0 === largePayload.key_0);
}

{
  // Special characters in payload
  const specialPayload = {
    name: "O'Brien & Co.",
    emoji: "test",
    unicode: "\u00e9\u00e8\u00ea",
    newline: "line1\nline2",
  };
  const specialToken = getToken(specialPayload, SECRET);
  const specialParsed = getPayload(specialToken);
  assert("special characters preserved", specialParsed?.name === "O'Brien & Co.");
  assert("unicode preserved", specialParsed?.unicode === "\u00e9\u00e8\u00ea");
}

{
  // Numeric payload values
  const numPayload = { count: 0, negative: -5, float: 3.14 };
  const numToken = getToken(numPayload, SECRET);
  const numParsed = getPayload(numToken);
  assert("zero preserved", numParsed?.count === 0);
  assert("negative preserved", numParsed?.negative === -5);
  assert("float preserved", numParsed?.float === 3.14);
}

{
  // Boolean payload
  const boolPayload = { active: true, deleted: false };
  const boolToken = getToken(boolPayload, SECRET);
  const boolParsed = getPayload(boolToken);
  assert("true preserved", boolParsed?.active === true);
  assert("false preserved", boolParsed?.deleted === false);
}

// ── Password Edge Cases ──────────────────────────────────────────

console.log("\n-- Password Edge Cases --");

{
  assert("empty password hashes and verifies", checkPassword("", hashPassword("")) === true);
  assert("unicode password", checkPassword("\u00fc\u00f6\u00e4", hashPassword("\u00fc\u00f6\u00e4")) === true);
  assert("long password", checkPassword("a".repeat(1000), hashPassword("a".repeat(1000))) === true);
  assert("password with special chars", checkPassword("p@$$w0rd!#%^&*()", hashPassword("p@$$w0rd!#%^&*()")) === true);
}

// ── Auth Middleware with RS256 ───────────────────────────────────

console.log("\n-- Auth Middleware RS256 --");

{
  const mwRsa = authMiddleware(publicKey, "RS256");
  const rsaToken = getToken({ userId: 88 }, privateKey, 3600, "RS256");
  const r = await throughMiddleware(mwRsa, `Bearer ${rsaToken}`);
  assert("RS256 middleware calls next() for valid token", r.ran === true);
  assert("RS256 middleware attaches auth", r.auth?.userId === 88);
}

// ── getToken with explicit secret ───────────────────────────────

console.log("\n-- getToken with explicit secret --");

{
  process.env.TINA4_SECRET = SECRET;
  const tokenWithSecret = getToken({ userId: 1 }, "custom-secret-xyz-0123456789abcdef", 3600);
  assert("getToken with explicit secret returns a string", typeof tokenWithSecret === "string");
  // Token signed with custom secret — env SECRET should NOT validate it
  process.env.TINA4_SECRET = "different-secret-0123456789abcde";
  assert("token signed with custom secret is invalid with different env SECRET", validToken(tokenWithSecret) === null);
  // Restore
  process.env.TINA4_SECRET = SECRET;
}

{
  // Back-compat: passing expiresIn as second arg still works
  const tokenBackCompat = getToken({ userId: 2 }, 1800);
  assert("getToken back-compat (expiresIn as 2nd arg) returns string", typeof tokenBackCompat === "string");
  assert("getToken back-compat token is valid", validToken(tokenBackCompat) !== null);
}

// ── authenticateRequest with explicit secret ─────────────────────

console.log("\n-- authenticateRequest with explicit secret --");

{
  // CONTRACT (fixed in 3.13.92): authenticateRequest FORWARDS both overrides.
  //
  // This test previously pinned the OPPOSITE - it asserted the secret param was
  // ignored and env always governed. That was documenting a bug as a contract:
  // Python, PHP and Ruby all honour these overrides, so Node silently diverged
  // and the test made the divergence look intentional. Inverted deliberately.
  const origSecret = process.env.TINA4_SECRET;
  const origAlg = process.env.TINA4_JWT_ALGORITHM;
  try {
    // (a) No override -> env is still the source of truth (unchanged behaviour).
    process.env.TINA4_SECRET = "my-explicit-secret-0123456789abc";
    const token = getToken({ userId: 55 });
    const ok = authenticateRequest({ authorization: `Bearer ${token}` });
    assert("authenticateRequest validates against env TINA4_SECRET (userId === 55)", ok?.userId === 55);

    // (b) POSITIVE: the secret param now overrides env. A token signed under a
    //     different secret authenticates when that secret is passed explicitly.
    const tokenOther = getToken({ userId: 56 }, "param-only-secret-0123456789abcdef");
    process.env.TINA4_SECRET = "different-env-secret-0123456789a";
    const viaParam = authenticateRequest({ authorization: `Bearer ${tokenOther}` }, "param-only-secret-0123456789abcdef");
    assert("authenticateRequest HONOURS the secret override (userId === 56)", viaParam?.userId === 56);

    // (c) NEGATIVE: without the override that same token must still fail, so (b)
    //     proves the override and not merely a permissive check.
    const noOverride = authenticateRequest({ authorization: `Bearer ${tokenOther}` });
    assert("without the override the same token is rejected", noOverride === null);

    // (d) POSITIVE: the algorithm param overrides env too. It used to default to
    //     the literal "HS256", which additionally shadowed TINA4_JWT_ALGORITHM.
    process.env.TINA4_SECRET = "alg-override-secret-0123456789ab";
    delete process.env.TINA4_JWT_ALGORITHM;
    const hs512 = getToken({ userId: 57 }, "alg-override-secret-0123456789ab", 60, "HS512");
    const wrongAlg = authenticateRequest({ authorization: `Bearer ${hs512}` });
    assert("an HS512 token is rejected under the HS256 default", wrongAlg === null);
    const rightAlg = authenticateRequest({ authorization: `Bearer ${hs512}` }, undefined, "HS512");
    assert("authenticateRequest HONOURS the algorithm override (userId === 57)", rightAlg?.userId === 57);
  } finally {
    process.env.TINA4_SECRET = origSecret;
    if (origAlg === undefined) delete process.env.TINA4_JWT_ALGORITHM;
    else process.env.TINA4_JWT_ALGORITHM = origAlg;
  }
}

// ── Restore the environment this file changed ───────────────────

for (const [k, v] of Object.entries(savedEnv)) {
  if (v === undefined) delete process.env[k]; else process.env[k] = v;
}

// ── Summary ───────────────────────────────────────────────────────

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${passed} passed\x1b[0m, \x1b[31m${failed} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(failed > 0 ? 1 : 0);
