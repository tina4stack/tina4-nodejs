/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * CORS - the runner for cors_contract.json (ADR-0018, ADR-0048, ADR-0066).
 *
 * tina4-documentation/plan/v3/fixtures/cors_contract.json names these cases; the
 * Python, PHP and Ruby suites carry the same names.
 *
 *   - deny by default: no policy grants nobody; an allow-list grants only its own;
 *   - a same-origin request (Origin equals the request's own scheme + host) is
 *     neither warned about nor granted anything - with or without a policy;
 *   - the warning for a refused origin names it, says how to add THAT origin
 *     and never advises '*';
 *   - refusals are remembered by REASON, never by origin (bounded diagnostics);
 *   - ADR-0048 (accepted 2026-12-08): a default app applies the policy with no
 *     registration; '*' with credentials stops startup naming both settings; an
 *     allowed actual response exposes X-Request-ID (configurable), a preflight
 *     and a refusal expose nothing; one policy is resolved after .env loads and
 *     validated, so every policy.invalid vector in the fixture stops boot naming
 *     its key, every policy.valid vector boots and grants as listed, and
 *     changing the environment after startup changes nothing.
 *
 * The fixture is a byte-identical copy (test/fixtures/cors_contract.json); the
 * startup vectors are read from it, not copied into this file.
 *
 * NO MOCKS: every case boots a REAL startServer() in a fresh child process (so
 * the warn-once ledger starts empty), makes real HTTP requests, reads the
 * child's REAL stdout where Log writes, and reads the ledger back from a route
 * running inside that same server.
 *
 * Run with: npx tsx test/corsContract.test.ts
 */
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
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

const ALLOWED = "https://allowed.example";
const OTHER = "https://other.example";
const REASONS = new Set(["unconfigured", "denied", "wildcard-credentials"]);
const REPO = resolve(import.meta.dirname, "..");
const TEST_DIR = mkdtempSync(join(tmpdir(), "tina4-cors-contract-"));
mkdirSync(join(TEST_DIR, "src/routes/cors-contract/save"), { recursive: true });
mkdirSync(join(TEST_DIR, "src/routes/cors-contract/ledger"), { recursive: true });
mkdirSync(join(TEST_DIR, "src/routes/cors-contract/environ"), { recursive: true });
writeFileSync(join(TEST_DIR, "src/routes/cors-contract/environ/post.ts"), `
export const noAuth = true;
export default async function (req: any, res: any) {
  // Rewrites the process environment AFTER startup. The policy must not follow it.
  process.env.TINA4_CORS_ORIGINS = "https://other.example";
  process.env.TINA4_CORS_EXPOSE_HEADERS = "X-Changed";
  return res.json({ changed: true });
}
`);
writeFileSync(join(TEST_DIR, "package.json"), '{"type":"module"}');
writeFileSync(join(TEST_DIR, "src/routes/cors-contract/save/post.ts"), `
export const noAuth = true;
export default async function (req: any, res: any) {
  return res.json({ saved: true });
}
`);
writeFileSync(join(TEST_DIR, "src/routes/cors-contract/ledger/get.ts"), `
import { corsWarningReasons } from ${JSON.stringify(pathToFileURL(join(REPO, "packages/core/src/middleware.ts")).href)};
export default async function (req: any, res: any) {
  return res.json({ keys: corsWarningReasons() });
}
`);
writeFileSync(join(TEST_DIR, "server.ts"), `
import { startServer } from ${JSON.stringify(pathToFileURL(join(REPO, "packages/core/src/index.ts")).href)};
await startServer({ port: Number(process.env.PORT), basePath: ${JSON.stringify(TEST_DIR)} });
console.log("TEST-SERVER-READY");
`);

interface Server { port: number; child: ChildProcess; output: () => string }
interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "cors_contract.json"), "utf8"));
const POLICY = FIXTURE.policy as {
  keys: string[];
  expose_headers_default: string;
  expose_headers_configured: { env: string; header: string };
  invalid: { env: Record<string, string>; names: string[]; why: string }[];
  valid: { env: Record<string, string>; origin: string; allow_origin: string; allow_credentials: string | null }[];
};

/** A child server process for env; nothing CORS leaks in from the outer environment. */
async function spawnServer(env: Record<string, string>): Promise<{ port: number; child: ChildProcess; output: () => string }> {
  const port = await freePort();
  const childEnv: Record<string, string | undefined> = {
    ...process.env, PORT: String(port), TINA4_DEBUG: "false", TINA4_RATE_LIMIT: "100000",
    TINA4_OVERRIDE_CLIENT: "true", TINA4_NO_AI_PORT: "true", TINA4_NO_BROWSER: "true",
  };
  if ((childEnv.TINA4_SECRET ?? "").length < 32) childEnv.TINA4_SECRET = "cors-contract-node-secret-0123456789abcdef";
  for (const key of POLICY.keys) delete childEnv[key];
  delete childEnv.TINA4_ENV_FILE;
  Object.assign(childEnv, env);
  const child = spawn(process.execPath, ["--import", "tsx", join(TEST_DIR, "server.ts")], {
    cwd: REPO, env: childEnv as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout!.on("data", (chunk) => { out += chunk; });
  child.stderr!.on("data", (chunk) => { out += chunk; });
  return { port, child, output: () => out };
}

async function boot(origins?: string, env: Record<string, string> = {}): Promise<Server> {
  const { port, child, output } = await spawnServer({ ...(origins ? { TINA4_CORS_ORIGINS: origins } : {}), ...env });
  const out = { get value() { return output(); } };
  await new Promise<void>((ready, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${out.value}`)), 60000);
    const poll = setInterval(() => {
      if (out.value.includes("TEST-SERVER-READY")) { clearInterval(poll); clearTimeout(timer); ready(); }
    }, 50);
    child.on("exit", (code) => { clearInterval(poll); clearTimeout(timer); reject(new Error(`server exited ${code}:\n${out.value}`)); });
  });
  return { port, child, output };
}

function listening(port: number): Promise<boolean> {
  return new Promise((answer) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => { socket.destroy(); answer(true); });
    socket.once("error", () => answer(false));
  });
}

/**
 * Start the server with env and wait for it to stop on its own. A server that
 * starts is a failure of the case, so it is killed after 60 s (code null).
 */
async function bootExpectingRefusal(env: Record<string, string>): Promise<{ code: number | null; output: string; listened: boolean }> {
  const { port, child, output } = await spawnServer(env);
  let code: number | null = null;
  let exited = false;
  child.on("exit", (status) => { exited = true; code = status; });
  let listened = false;
  const deadline = Date.now() + 60000;
  while (!exited && Date.now() < deadline) {
    listened = listened || await listening(port);
    await new Promise((settle) => setTimeout(settle, 200));
  }
  if (!exited) {
    child.kill("SIGKILL");
    await new Promise((settle) => child.once("exit", settle));
    code = null;
  }
  return { code, output: output(), listened };
}

function send(port: number, method: string, path: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((done, reject) => {
    const request = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => done({ status: response.statusCode ?? 0, headers: response.headers, body }));
    });
    request.on("error", reject);
    request.end(method === "POST" ? "{}" : undefined);
  });
}

const post = (server: Server, origin: string) =>
  send(server.port, "POST", "/cors-contract/save", { "Content-Type": "application/json", Origin: origin });

async function corsWarnings(server: Server): Promise<string[]> {
  await new Promise((settle) => setTimeout(settle, 150));
  return server.output().split("\n").filter((line) => line.includes("CORS"));
}

async function withServer(origins: string | undefined, body: (server: Server) => Promise<void>, env: Record<string, string> = {}): Promise<void> {
  const server = await boot(origins, env);
  try {
    await body(server);
  } finally {
    server.child.kill("SIGKILL");
  }
}

const accessControl = (reply: Reply) => Object.keys(reply.headers).filter((name) => name.startsWith("access-control-"));

console.log("=== CORS contract (cors_contract.json) ===");

await withServer(undefined, async (server) => {
  const reply = await post(server, OTHER);
  assert("a cross origin request is denied by default",
    reply.status === 200 && reply.headers["access-control-allow-origin"] === undefined,
    `status=${reply.status} acao=${String(reply.headers["access-control-allow-origin"])}`);
});

await withServer(ALLOWED, async (server) => {
  const listed = await post(server, ALLOWED);
  const unlisted = await post(server, OTHER);
  assert("only a listed origin is granted",
    listed.headers["access-control-allow-origin"] === ALLOWED && unlisted.headers["access-control-allow-origin"] === undefined,
    `listed=${String(listed.headers["access-control-allow-origin"])} unlisted=${String(unlisted.headers["access-control-allow-origin"])}`);
});

for (const policy of [undefined, ALLOWED]) {
  await withServer(policy, async (server) => {
    const reply = await post(server, `http://127.0.0.1:${server.port}`);
    const warnings = await corsWarnings(server);
    assert(`a same origin request is neither warned about nor granted (policy=${policy ?? "unset"})`,
      reply.status === 200 && accessControl(reply).length === 0 && warnings.length === 0,
      `granted=${JSON.stringify(accessControl(reply))} warnings=${JSON.stringify(warnings)}`);
  });
}

await withServer(undefined, async (server) => {
  await post(server, `http://127.0.0.1:${server.port + 1}`);
  const portWarnings = await corsWarnings(server);
  await withServer(undefined, async (schemeServer) => {
    await post(schemeServer, `https://127.0.0.1:${schemeServer.port}`);
    const schemeWarnings = await corsWarnings(schemeServer);
    assert("a different port or scheme is cross origin", portWarnings.length === 1 && schemeWarnings.length === 1,
      `port=${JSON.stringify(portWarnings)} scheme=${JSON.stringify(schemeWarnings)}`);
  });
});

for (const policy of [undefined, ALLOWED]) {
  await withServer(policy, async (server) => {
    await post(server, OTHER);
    const warnings = await corsWarnings(server);
    const line = warnings[0] ?? "";
    assert(`a refused origin warning names the origin and never advises a wildcard (policy=${policy ?? "unset"})`,
      warnings.length === 1 && line.split(/\s+/).some((token) => token === OTHER) && line.includes("TINA4_CORS_ORIGINS") && !line.includes("*"),
      `warnings=${JSON.stringify(warnings)}`);
  });
}

for (const policy of [undefined, ALLOWED]) {
  await withServer(policy, async (server) => {
    for (let number = 0; number < 30; number++) await post(server, `https://probe${number}.attacker.example`);
    const warnings = await corsWarnings(server);
    const keys: string[] = JSON.parse((await send(server.port, "GET", "/cors-contract/ledger")).body).keys;
    assert(`many refused origins produce one warning per reason and no per origin ledger (policy=${policy ?? "unset"})`,
      warnings.length === 1 && keys.every((key) => REASONS.has(key)),
      `warnings=${warnings.length} ledger=${JSON.stringify(keys).slice(0, 200)}`);
  });
}

// ---------------------------------------------------------------- ADR-0048

const preflight = (server: Server, origin: string) =>
  send(server.port, "OPTIONS", "/cors-contract/save", { Origin: origin, "Access-Control-Request-Method": "POST" });

{
  const app = readFileSync(join(TEST_DIR, "server.ts"), "utf8");
  await withServer(ALLOWED, async (server) => {
    const reply = await post(server, ALLOWED);
    assert("a default app applies the cors policy without registering it",
      !/CorsMiddleware|cors\(/.test(app) && reply.headers["access-control-allow-origin"] === ALLOWED,
      `acao=${String(reply.headers["access-control-allow-origin"])}`);
  });
}

{
  const refused = await bootExpectingRefusal({ TINA4_CORS_ORIGINS: "*", TINA4_CORS_CREDENTIALS: "true" });
  assert("a wildcard origin with credentials fails startup naming both settings",
    refused.code !== null && refused.code !== 0 && !refused.listened
      && refused.output.includes("TINA4_CORS_ORIGINS") && refused.output.includes("TINA4_CORS_CREDENTIALS"),
    `code=${refused.code} listened=${refused.listened} output=${refused.output.slice(-400)}`);
}

await withServer(ALLOWED, async (server) => {
  const reply = await post(server, ALLOWED);
  assert("a listed origin with credentials starts and grants credentials",
    reply.headers["access-control-allow-origin"] === ALLOWED && reply.headers["access-control-allow-credentials"] === "true",
    JSON.stringify(reply.headers));
}, { TINA4_CORS_CREDENTIALS: "true" });

{
  let listed: Reply | undefined;
  let wildcard: Reply | undefined;
  await withServer(ALLOWED, async (server) => { listed = await post(server, ALLOWED); });
  await withServer("*", async (server) => { wildcard = await post(server, OTHER); });
  assert("an allowed response exposes x request id by default",
    [listed, wildcard].every((reply) => reply?.headers["access-control-expose-headers"] === POLICY.expose_headers_default),
    `listed=${String(listed?.headers["access-control-expose-headers"])} wildcard=${String(wildcard?.headers["access-control-expose-headers"])}`);
}

await withServer(ALLOWED, async (server) => {
  const reply = await post(server, ALLOWED);
  assert("expose headers is configurable",
    reply.headers["access-control-expose-headers"] === POLICY.expose_headers_configured.header,
    String(reply.headers["access-control-expose-headers"]));
}, { TINA4_CORS_EXPOSE_HEADERS: POLICY.expose_headers_configured.env });

await withServer(ALLOWED, async (server) => {
  const asked = await preflight(server, ALLOWED);
  const refused = await post(server, OTHER);
  assert("a preflight and a refused response carry no expose headers",
    asked.status === 204 && asked.headers["access-control-allow-origin"] === ALLOWED
      && asked.headers["access-control-expose-headers"] === undefined
      && refused.headers["access-control-expose-headers"] === undefined,
    `preflight=${JSON.stringify(asked.headers)} refused=${JSON.stringify(refused.headers)}`);
});

{
  const envFile = join(mkdtempSync(join(tmpdir(), "tina4-cors-dotenv-")), ".env");
  writeFileSync(envFile, `TINA4_CORS_ORIGINS=${ALLOWED}\nTINA4_CORS_EXPOSE_HEADERS=X-From-Dotenv\n`);
  await withServer(undefined, async (server) => {
    const reply = await post(server, ALLOWED);
    assert("a policy set only in dotenv is applied",
      reply.headers["access-control-allow-origin"] === ALLOWED && reply.headers["access-control-expose-headers"] === "X-From-Dotenv",
      JSON.stringify(reply.headers));
  }, { TINA4_ENV_FILE: envFile });
}

{
  const failures: string[] = [];
  const vectors = [...POLICY.invalid];
  while (vectors.length > 0) {
    const batch = vectors.splice(0, 6);
    const boots = await Promise.all(batch.map((vector) => bootExpectingRefusal(vector.env)));
    batch.forEach((vector, index) => {
      const result = boots[index];
      if (result.code === null || result.code === 0 || result.listened) {
        failures.push(`${JSON.stringify(vector.env)} started (exit ${result.code}) - ${vector.why}`);
      } else if (!vector.names.every((name) => result.output.includes(name))) {
        failures.push(`${JSON.stringify(vector.env)} stopped without naming ${vector.names}: ${result.output.slice(-300)}`);
      }
    });
  }
  assert("an invalid cors setting fails startup naming the setting", failures.length === 0, failures.join("\n"));
}

{
  const failures: string[] = [];
  for (const vector of POLICY.valid) {
    try {
      await withServer(undefined, async (server) => {
        const reply = await post(server, vector.origin);
        const credentials = reply.headers["access-control-allow-credentials"] ?? null;
        if (reply.headers["access-control-allow-origin"] !== vector.allow_origin || credentials !== vector.allow_credentials) {
          failures.push(`${JSON.stringify(vector.env)}: ${JSON.stringify(reply.headers)}`);
        }
      }, vector.env);
    } catch (error) {
      failures.push(`${JSON.stringify(vector.env)} did not start: ${String(error).slice(-300)}`);
    }
  }
  assert("a valid cors setting starts and grants as listed", failures.length === 0, failures.join("\n"));
}

await withServer(ALLOWED, async (server) => {
  await send(server.port, "POST", "/cors-contract/environ", { "Content-Type": "application/json", Origin: ALLOWED });
  const listed = await post(server, ALLOWED);
  const other = await post(server, OTHER);
  assert("the policy does not change after startup",
    listed.headers["access-control-allow-origin"] === ALLOWED
      && listed.headers["access-control-expose-headers"] === POLICY.expose_headers_default
      && other.headers["access-control-allow-origin"] === undefined,
    `listed=${JSON.stringify(listed.headers)} other=${String(other.headers["access-control-allow-origin"])}`);
});

try { rmSync(TEST_DIR, { recursive: true, force: true }); } catch { /* ignore */ }

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
