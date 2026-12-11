/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * TINA4_COEP - the Cross-Origin-Embedder-Policy opt-in (ADR-0097).
 *
 * tina4-documentation/plan/v3/fixtures/securityheaders_contract.json names these
 * cases (invariant secheaders-coep-opt-in); the Python, PHP and Ruby suites carry
 * the same names.
 *
 *   - unset or blank: no Cross-Origin-Embedder-Policy header at all;
 *   - require-corp, credentialless or unsafe-none: sent exactly as written, on a
 *     routed response, a static file and a 404 alike;
 *   - any other value: no header, one warning naming the value and the three
 *     values that work, and the request is still served;
 *   - a header a route set itself is kept.
 *
 * NO MOCKS: every case boots a REAL startServer() in a fresh child process, makes
 * real HTTP requests and reads the child's REAL stdout where Log writes.
 *
 * Mutation-proved: emitting COEP with a default value turns "coep is absent by
 * default" red; sending an unrecognised value verbatim turns "an invalid tina4
 * coep value sends no header and warns" red.
 *
 * Run with: npx tsx test/coepContract.test.ts
 */
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { freePort } from "./freePort.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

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

const COEP = "cross-origin-embedder-policy";
const VALID = ["require-corp", "credentialless", "unsafe-none"];
const REPO = resolve(import.meta.dirname, "..");
const TEST_DIR = mkdtempSync(join(tmpdir(), "tina4-coep-contract-"));
mkdirSync(join(TEST_DIR, "src/routes/coep-probe"), { recursive: true });
mkdirSync(join(TEST_DIR, "src/routes/coep-own"), { recursive: true });
mkdirSync(join(TEST_DIR, "src/public"), { recursive: true });
writeFileSync(join(TEST_DIR, "package.json"), '{"type":"module"}');
writeFileSync(join(TEST_DIR, "src/public/coep.txt"), "static");
writeFileSync(join(TEST_DIR, "src/routes/coep-probe/get.ts"), `
export default async function (req: any, res: any) {
  return res.text("ok");
}
`);
writeFileSync(join(TEST_DIR, "src/routes/coep-own/get.ts"), `
export default async function (req: any, res: any) {
  res.header("Cross-Origin-Embedder-Policy", "credentialless");
  return res.text("own");
}
`);
writeFileSync(join(TEST_DIR, "server.ts"), `
import { startServer } from ${JSON.stringify(pathToFileURL(join(REPO, "packages/core/src/index.ts")).href)};
await startServer({ port: Number(process.env.PORT), basePath: ${JSON.stringify(TEST_DIR)} });
console.log("TEST-SERVER-READY");
`);

interface Server { port: number; child: ChildProcess; output: () => string }
interface Reply { status: number; headers: http.IncomingHttpHeaders }

async function boot(coep: string | undefined): Promise<Server> {
  const port = await freePort();
  const childEnv: Record<string, string | undefined> = {
    ...process.env, PORT: String(port), TINA4_DEBUG: "false", TINA4_RATE_LIMIT: "100000",
    TINA4_OVERRIDE_CLIENT: "true", TINA4_NO_AI_PORT: "true", TINA4_NO_BROWSER: "true",
    TINA4_CSP: "default-src 'self'", TINA4_SECRET: "coep-contract-node-secret-0123456789abcdef",
  };
  delete childEnv.TINA4_COEP;
  delete childEnv.TINA4_COOP;
  if (coep !== undefined) childEnv.TINA4_COEP = coep;
  const child = spawn(process.execPath, ["--import", "tsx", join(TEST_DIR, "server.ts")], {
    cwd: REPO, env: childEnv as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout!.on("data", (chunk) => { out += chunk; });
  child.stderr!.on("data", (chunk) => { out += chunk; });
  await new Promise<void>((ready, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 60000);
    const poll = setInterval(() => {
      if (out.includes("TEST-SERVER-READY")) { clearInterval(poll); clearTimeout(timer); ready(); }
    }, 50);
    child.on("exit", (code) => { clearInterval(poll); clearTimeout(timer); reject(new Error(`server exited ${code}:\n${out}`)); });
  });
  return { port, child, output: () => out };
}

function get(port: number, path: string): Promise<Reply> {
  return new Promise((done, reject) => {
    const request = http.request({ hostname: "127.0.0.1", port, path, method: "GET" }, (response) => {
      response.resume();
      response.on("end", () => done({ status: response.statusCode ?? 0, headers: response.headers }));
    });
    request.on("error", reject);
    request.end();
  });
}

async function coepWarnings(server: Server): Promise<string[]> {
  await new Promise((settle) => setTimeout(settle, 150));
  return server.output().split("\n").filter((line) => line.includes("TINA4_COEP"));
}

async function withServer(coep: string | undefined, body: (server: Server) => Promise<void>): Promise<void> {
  const server = await boot(coep);
  try {
    await body(server);
  } finally {
    server.child.kill("SIGKILL");
  }
}

console.log("=== TINA4_COEP contract (securityheaders_contract.json) ===");

for (const setting of [undefined, "", "   "]) {
  await withServer(setting, async (server) => {
    const reply = await get(server.port, "/coep-probe");
    const warnings = await coepWarnings(server);
    assert(`coep is absent by default (TINA4_COEP=${JSON.stringify(setting ?? null)})`,
      reply.status === 200 && reply.headers[COEP] === undefined
        && reply.headers["cross-origin-opener-policy"] === "same-origin-allow-popups" && warnings.length === 0,
      `status=${reply.status} coep=${String(reply.headers[COEP])} coop=${String(reply.headers["cross-origin-opener-policy"])} warnings=${JSON.stringify(warnings)}`);
  });
}

for (const value of VALID) {
  await withServer(value, async (server) => {
    const reply = await get(server.port, "/coep-probe");
    const warnings = await coepWarnings(server);
    assert(`a valid tina4 coep value is sent as written (${value})`,
      reply.status === 200 && reply.headers[COEP] === value && warnings.length === 0,
      `status=${reply.status} coep=${String(reply.headers[COEP])} warnings=${JSON.stringify(warnings)}`);
  });
}

for (const value of ["require_corp", "Require-Corp", "same-origin"]) {
  await withServer(value, async (server) => {
    const replies = [await get(server.port, "/coep-probe"), await get(server.port, "/coep-probe"), await get(server.port, "/coep-probe")];
    const warnings = await coepWarnings(server);
    const line = warnings[0] ?? "";
    assert(`an invalid tina4 coep value sends no header and warns (${value})`,
      replies.every((reply) => reply.status === 200 && reply.headers[COEP] === undefined)
        && warnings.length === 1 && line.includes(value) && VALID.every((named) => line.includes(named)),
      `replies=${JSON.stringify(replies.map((r) => [r.status, r.headers[COEP]]))} warnings=${JSON.stringify(warnings)}`);
  });
}

await withServer("require-corp", async (server) => {
  for (const [path, want] of [["/coep-probe", 200], ["/coep.txt", 200], ["/no-such-page", 404]] as const) {
    const reply = await get(server.port, path);
    assert(`coep rides every response (${path})`,
      reply.status === want && reply.headers[COEP] === "require-corp",
      `status=${reply.status} coep=${String(reply.headers[COEP])}`);
  }
  const own = await get(server.port, "/coep-own");
  assert("a route set coep is not overwritten",
    own.status === 200 && own.headers[COEP] === "credentialless",
    `status=${own.status} coep=${String(own.headers[COEP])}`);
});

try { rmSync(TEST_DIR, { recursive: true, force: true }); } catch { /* ignore */ }

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
