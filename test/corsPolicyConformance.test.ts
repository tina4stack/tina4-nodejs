/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * CORS policy conformance - deny by default, no wildcard+credentials, Vary: Origin.
 *
 * Feature 10 (CORS middleware) conformance suite. See ADR-0018.
 *
 * Three rules, each pinned positive AND negative, driven through a REAL HTTP
 * server started by the REAL startServer() with REAL http.request calls.
 * NO MOCKS. One server per policy, because the middleware reads its config
 * when the server is built - exactly as it does in production.
 *
 * 1. DENY BY DEFAULT. With TINA4_CORS_ORIGINS unset, no
 *    Access-Control-Allow-Origin is emitted and the browser's own CORS check
 *    blocks the request. "*" still works, but must be asked for.
 *
 * 2. NEVER ACAO: * WITH CREDENTIALS. The Fetch Standard's CORS check treats
 *    "*" as a literal once the request's credentials mode is "include", so the
 *    pair is rejected by every browser. Node's DEFAULT pipeline used cors(),
 *    which never read TINA4_CORS_CREDENTIALS at all - a documented env var
 *    that silently did nothing (measured 2026-07-31).
 *
 * 3. VARY: ORIGIN WHENEVER ACAO IS COMPUTED FROM THE REQUEST. RFC 9110
 *    s12.5.5: a Vary field name list tells cache recipients they "MUST NOT use
 *    this response to satisfy a later request unless the later request has the
 *    same values for the listed header fields as the original request".
 *    Emitted on an allow-list MISS as well as a match - Node previously
 *    emitted it only on a match, which still lets a cache serve the no-ACAO
 *    response for origin B to origin A. NOT emitted for a constant "*".
 *
 * Access-Control-Allow-Methods / -Allow-Headers are static configured lists
 * here, never derived from the request's Access-Control-Request-* headers, so
 * those field names deliberately do NOT appear in Vary.
 *
 * Same case names in all four:
 *   tina4-python/tests/test_cors_policy_conformance.py
 *   tina4-php/tests/CorsPolicyConformanceTest.php
 *   tina4-ruby/spec/cors_policy_conformance_spec.rb
 */
import http from "node:http";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const GOOD = "https://good.example";
const EVIL = "https://evil.example";

let pass = 0;
let fail = 0;

function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}

const root = mkdtempSync(join(tmpdir(), "tina4-cors-policy-"));
mkdirSync(join(root, "src/routes/api/thing"), { recursive: true });
writeFileSync(join(root, "package.json"), '{"type":"module"}');
writeFileSync(
  join(root, "src/routes/api/thing/get.ts"),
  "export default async function (req: any, res: any) { res.json({ ok: true }); }\n"
);

// The class form, run by a real route on the real request after the default
// cors() stage: it reports the Access-Control-* headers it set.
mkdirSync(join(root, "src/routes/api/class-form"), { recursive: true });
writeFileSync(
  join(root, "src/routes/api/class-form/get.ts"),
  `import { CorsMiddleware } from ${JSON.stringify(new URL("../packages/core/src/middleware.ts", import.meta.url).href)};\n`
  + "export default async function (req: any, res: any) {\n"
  + "  CorsMiddleware.beforeCors(req, res);\n"
  + "  const set = res.raw.getHeaders();\n"
  + "  res.json(Object.fromEntries(Object.entries(set).filter(([n]) => n.startsWith(\"access-control-\")).map(([n, v]) => [n, String(v)])));\n"
  + "}\n"
);

process.env.TINA4_RATE_LIMIT = "100000";
let port = 3411;

interface Result { status: number; headers: http.IncomingHttpHeaders; }

function request(p: number, method: string, headers: Record<string, string>): Promise<Result> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port: p, path: "/api/thing", method, headers },
      (res) => {
        res.on("data", () => {});
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Start a REAL server with an exact CORS policy, run the probes against it,
 * and shut it down. The policy is env-driven and read at construction, which
 * is why each policy needs its own server rather than a shared one.
 */
async function withPolicy(
  origins: string | undefined,
  credentials: string | undefined,
  body: (call: (method: string, headers?: Record<string, string>) => Promise<Result>) => Promise<void>
): Promise<void> {
  if (origins === undefined) delete process.env.TINA4_CORS_ORIGINS;
  else process.env.TINA4_CORS_ORIGINS = origins;
  if (credentials === undefined) delete process.env.TINA4_CORS_CREDENTIALS;
  else process.env.TINA4_CORS_CREDENTIALS = credentials;

  const thisPort = port++;
  const server = await startServer({
    port: thisPort,
    routesDir: join(root, "src/routes"),
    modelsDir: join(root, "src/models"),
    staticDir: join(root, "public"),
  });
  try {
    await body((method, headers = {}) => request(thisPort, method, headers));
  } finally {
    server.close();
  }
}

console.log("=== CORS policy conformance ===\n");

// ------------------------------------------------------------ deny by default

console.log("--- deny by default ---");

await withPolicy(undefined, undefined, async (call) => {
  const res = await call("GET", { Origin: EVIL });
  assert(
    "deny by default emits no allow origin",
    res.headers["access-control-allow-origin"] === undefined,
    `got "${res.headers["access-control-allow-origin"]}" - an unconfigured app must not hand out ACAO`
  );

  // CORS is a BROWSER mechanism. curl and server-to-server are unaffected.
  const plain = await call("GET");
  assert(
    "deny by default still serves non browser clients",
    plain.status === 200 && plain.headers["access-control-allow-origin"] === undefined,
    `status=${plain.status}`
  );

  const preflight = await call("OPTIONS", { Origin: EVIL, "Access-Control-Request-Method": "GET" });
  assert(
    "preflight status is unchanged when denied",
    preflight.status === 204 && preflight.headers["access-control-allow-origin"] === undefined,
    `status=${preflight.status} - denying must not change the status, the browser does the blocking`
  );
});

await withPolicy("*", undefined, async (call) => {
  const res = await call("GET", { Origin: EVIL });
  assert(
    "explicit wildcard still allows any origin",
    res.headers["access-control-allow-origin"] === "*",
    `got "${res.headers["access-control-allow-origin"]}"`
  );
  assert(
    "constant wildcard does not vary on origin",
    res.headers["vary"] === undefined || !String(res.headers["vary"]).toLowerCase().includes("origin"),
    `got vary="${res.headers["vary"]}" - a constant * is identical for everyone`
  );
});

// -------------------------------------------------- wildcard never + credentials

console.log("\n--- credentials ---");

// ADR-0048: the pair is refused at startup now (proven end to end, exit code
// and all, by corsContract.test.ts), so no server ever emits it.
{
  let refusal = "";
  try {
    await withPolicy("*", "true", async () => { /* must never be reached */ });
  } catch (error) {
    refusal = String(error);
  }
  assert(
    "wildcard never pairs with credentials",
    refusal.includes("CorsConfigError") && refusal.includes("TINA4_CORS_ORIGINS") && refusal.includes("TINA4_CORS_CREDENTIALS"),
    `startServer() with TINA4_CORS_ORIGINS='*' and credentials did not refuse: ${refusal || "it started"}`
  );
}

await withPolicy(`${GOOD},https://other.example`, "true", async (call) => {
  const res = await call("GET", { Origin: GOOD });
  assert(
    "allow list match reflects origin and credentials",
    res.headers["access-control-allow-origin"] === GOOD
      && res.headers["access-control-allow-credentials"] === "true",
    `ACAO="${res.headers["access-control-allow-origin"]}" ACAC="${res.headers["access-control-allow-credentials"]}" `
      + "- TINA4_CORS_CREDENTIALS must actually be honoured by the default pipeline"
  );
});

await withPolicy(GOOD, "true", async (call) => {
  const res = await call("GET", { Origin: EVIL });
  assert(
    "allow list miss emits no allow origin",
    res.headers["access-control-allow-origin"] === undefined
      && res.headers["access-control-allow-credentials"] === undefined,
    `ACAO="${res.headers["access-control-allow-origin"]}"`
  );
});

// -------------------------------------------------------------------------- Vary

console.log("\n--- Vary ---");

await withPolicy(GOOD, undefined, async (call) => {
  const match = await call("GET", { Origin: GOOD });
  const miss = await call("GET", { Origin: EVIL });
  assert(
    "allow list always varies on origin",
    String(match.headers["vary"] ?? "").toLowerCase().includes("origin")
      && String(miss.headers["vary"] ?? "").toLowerCase().includes("origin"),
    `match vary="${match.headers["vary"]}" miss vary="${miss.headers["vary"]}" `
      + "- a MISS must vary too, or a shared cache can serve this no-ACAO response "
      + "to an origin that should have been allowed"
  );
});

// ------------------------------------- both middleware forms are ONE implementation

console.log("\n--- one implementation ---");

// Both forms read the ONE policy startServer() resolved (ADR-0048). Proven on a
// real server: the default pipeline answers through cors(); then, with the
// environment changed, a real route runs the class form on the real request
// and reports what it set. Had the class form computed anything of its own (a
// second implementation, or the environment re-read), the two would differ.
{
  // Route discovery imports a file once per process (keyed on its mtime), and
  // the servers above already took it; a newer mtime registers it again here.
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(root, "src/routes/api/class-form/get.ts"), later, later);
  await withPolicy(GOOD, "true", async (call) => {
    const pick = (headers: Record<string, unknown>) => Object.fromEntries(Object.entries(headers)
      .filter(([name]) => name.startsWith("access-control-")).map(([n, v]) => [n, String(v)]).sort());
    const functionForm = await call("GET", { Origin: GOOD });
    // What a class form that re-read the environment would now answer: "*", GET only, no credentials.
    process.env.TINA4_CORS_ORIGINS = "*";
    process.env.TINA4_CORS_METHODS = "GET";
    process.env.TINA4_CORS_CREDENTIALS = "false";
    const classForm: Record<string, unknown> = await new Promise((done, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port: port - 1, path: "/api/class-form", headers: { Origin: GOOD } }, (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => { try { done(JSON.parse(body)); } catch (error) { reject(new Error(body)); } });
      });
      req.on("error", reject);
      req.end();
    });
    assert(
      "both middleware forms produce identical headers",
      Object.keys(pick(classForm)).length > 0 && JSON.stringify(pick(functionForm.headers)) === JSON.stringify(pick(classForm)),
      `cors()=${JSON.stringify(pick(functionForm.headers))} CorsMiddleware=${JSON.stringify(pick(classForm))} `
        + "- two implementations of one feature is how TINA4_CORS_CREDENTIALS became "
        + "a silent no-op in the default pipeline"
    );
    delete process.env.TINA4_CORS_METHODS;
    assert(
      "the function form honours TINA4_CORS_CREDENTIALS",
      functionForm.headers["access-control-allow-credentials"] === "true",
      `got "${functionForm.headers["access-control-allow-credentials"]}" - cors() ignored this env var entirely`
    );
  });
}


// Cleanup
delete process.env.TINA4_CORS_METHODS;
delete process.env.TINA4_CORS_ORIGINS;
delete process.env.TINA4_CORS_CREDENTIALS;
delete process.env.TINA4_RATE_LIMIT;
rmSync(root, { recursive: true, force: true });

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
