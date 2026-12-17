/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Health and readiness (ADR-0046) - the Node runner for health_contract.json v3.
 *
 * test/fixtures/health_contract.json is a byte-identical copy of
 * tina4-documentation/plan/v3/fixtures/health_contract.json. Its data sections
 * (paths, path_validation, transport, readiness) drive the cases below; the
 * case names are the fixture's, so scripts/audit-contract-fixtures.py finds
 * them, and the Python, PHP and Ruby runners carry the same names.
 *
 * NO DOUBLES. Every behavioural case boots a REAL Tina4 app
 * (test/_healthContractApp.ts) in a child process with startServer() on a real
 * port, and talks to it over a real loopback socket. Readiness checks hit the
 * REAL lab PostgreSQL (TINA4_TEST_PG_URL): a slow check is a real pg_sleep, an
 * unreachable database is a real relay that was cut, and a hanging one is a
 * real TCP endpoint that accepts and never answers - which is exactly what a
 * blackholed database is. The relay sits between the app and the real
 * PostgreSQL, so the app opens a genuine connection before the test takes the
 * network away from it. The rate-limit check runs against the REAL lab Redis
 * (TINA4_TEST_REDIS_URL) behind the same kind of relay, and the drain case
 * sends the real graceful-shutdown signal to the child.
 *
 * Run with: npx tsx test/healthContract.test.ts
 */
import http from "node:http";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { TSX_CLI, TSX_LOADER_URL, killProcessTree } from "./_portableSpawn.ts";
import { spawnBreakable } from "./_ctrlBreak.ts";
import { freePort } from "./freePort.ts";
import {
  resolveSystemPaths, resolveReadinessTimeout, SystemRouteError, Readiness,
} from "../packages/core/src/index.ts";
import { Database } from "../packages/orm/src/index.ts";
import { SCAFFOLD_DOCKERFILE } from "../packages/cli/src/commands/init.ts";

const REPO = join(import.meta.dirname, "..");
const APP = join(REPO, "test", "_healthContractApp.ts");
const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "health_contract.json"), "utf8"));
const PACKAGE_VERSION: string = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version;
const PG_URL = process.env.TINA4_TEST_PG_URL ?? "";
const REDIS_URL = process.env.TINA4_TEST_REDIS_URL ?? "";
const SCRATCH = mkdtempSync(join(tmpdir(), "tina4-health-contract-"));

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

const requireServices = /^(1|true|yes|on)$/i.test(process.env.TINA4_REQUIRE_SERVICES ?? "");
function needsService(name: string, service: string, url: string, variable: string): boolean {
  if (url) return true;
  if (requireServices) {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} [needs:${service}] ${variable} is not set under TINA4_REQUIRE_SERVICES`);
    fail++;
  } else {
    console.log(`  \x1b[33mSKIP\x1b[0m ${name} [needs:${service}] ${variable} is not set`);
  }
  return false;
}
function needsPostgres(name: string): boolean {
  return needsService(name, "postgres", PG_URL, "TINA4_TEST_PG_URL");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── real HTTP over loopback ──────────────────────────────────────────────────

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

function request(port: number, method: string, path: string, headers: Record<string, string> = {}, timeoutMs = 15_000): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer in ${timeoutMs}ms`)));
    req.on("error", reject);
    req.end();
  });
}

function json(reply: Reply): any {
  try { return JSON.parse(reply.body); } catch { return null; }
}

// ── a real Tina4 app in a child process ──────────────────────────────────────

const PROBE_ENV = ["TINA4_HEALTH_PATH", "TINA4_READINESS_PATH", "TINA4_READINESS_TIMEOUT", "TINA4_DEBUG",
  "TINA4_PRODUCTION", "TINA4_DATABASE_URL", "TINA4_DATABASE_CONNECT_TIMEOUT", "TINA4_ENV_FILE"];

interface Booted { child: ChildProcess; port: number; dir: string; log: () => string }

let projects = 0;
function project(dotenv?: string): string {
  const dir = join(SCRATCH, `app${++projects}`);
  mkdirSync(join(dir, "src", "routes"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  if (dotenv !== undefined) writeFileSync(join(dir, ".env"), dotenv);
  return dir;
}

function childEnv(port: number, env: Record<string, string>): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const key of PROBE_ENV) delete base[key];
  return {
    ...base,
    PORT: String(port),
    TINA4_OVERRIDE_CLIENT: "true",
    TINA4_NO_BROWSER: "true",
    TINA4_NO_AI_PORT: "true",
    TINA4_AUTO_MIGRATE: "false",
    TINA4_DEBUG: "false",
    TINA4_SECRET: Buffer.byteLength(process.env.TINA4_SECRET ?? "") >= 32
      ? process.env.TINA4_SECRET! : "tina4-nodejs-health-contract-secret-0123456789",
    ...env,
  };
}

function spawnApp(dir: string, port: number, env: Record<string, string>): { child: ChildProcess; log: () => string } {
  const logPath = join(dir, "server.log");
  const fd = openSync(logPath, "w");
  const child = spawn(process.execPath, [TSX_CLI, APP], {
    cwd: dir, detached: process.platform !== "win32", stdio: ["ignore", fd, fd], env: childEnv(port, env),
  });
  closeSync(fd);
  return { child, log: () => readFileSync(logPath, "utf8") };
}

async function serve(env: Record<string, string> = {}, dotenv?: string): Promise<Booted> {
  const dir = project(dotenv);
  const port = await freePort();
  const { child, log } = spawnApp(dir, port, env);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && child.exitCode === null) {
    if (log().includes("health-contract-app: serving")) return { child, port, dir, log };
    await sleep(100);
  }
  const output = log();
  stop({ child, port, dir, log });
  throw new Error(`the app never came up:\n${output.slice(-3000)}`);
}

function stop(booted: Booted | undefined): void {
  if (!booted?.child.pid || booted.child.exitCode !== null) return;
  try { killProcessTree(booted.child.pid); } catch { /* already gone */ }
}

/** Run the app and require it to REFUSE to start; return its exit code and output. */
async function bootMustFail(env: Record<string, string>): Promise<{ code: number | null; output: string }> {
  const dir = project();
  const { child, log } = spawnApp(dir, await freePort(), env);
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => { stop({ child, port: 0, dir, log }); resolve(null); }, 90_000);
    child.on("exit", (c) => { clearTimeout(timer); resolve(c); });
  });
  return { code, output: log() };
}

async function withApp(env: Record<string, string>, body: (b: Booted) => Promise<void>, dotenv?: string): Promise<void> {
  const booted = await serve(env, dotenv);
  try {
    await body(booted);
  } finally {
    stop(booted);
  }
}

/**
 * A REAL TCP relay between the app and the lab PostgreSQL. The app opens a
 * genuine connection through it; the test then takes the network away:
 *
 *   cut()       drops every link and stops listening - connection refused
 *   blackhole() drops every link; new connections are ACCEPTED and never answered
 *   silence()   keeps every link open but forwards nothing either way, and
 *               blackholes new ones - a server that took the statement and hangs
 *
 * Every client socket is recorded with the moment it closed, which is how a
 * test sees that the APP gave up on it (a bounded driver timeout) rather than
 * holding it for the driver's default.
 */
class Relay {
  private server = net.createServer((client) => this.accept(client));
  private mode: "forward" | "blackhole" = "forward";
  private links: Array<{ client: net.Socket; upstream: net.Socket | null; live: boolean }> = [];
  readonly sockets: Array<{ mode: string; closedAt: number | null }> = [];
  port = 0;

  constructor(private upHost: string, private upPort: number) {}

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  url(base: string): string {
    const url = new URL(base);
    url.hostname = "127.0.0.1";
    url.port = String(this.port);
    return url.toString();
  }

  private accept(client: net.Socket): void {
    const record = { mode: this.mode, closedAt: null as number | null };
    this.sockets.push(record);
    client.on("close", () => { record.closedAt = performance.now(); });
    client.on("error", () => { /* the app reset it */ });
    if (this.mode === "blackhole") {
      // Read and discard, as a real endpoint does: a socket nobody reads never
      // sees the peer's FIN, so it could not tell that the app gave up.
      client.resume();
      this.links.push({ client, upstream: null, live: false });
      return;
    }
    const upstream = net.connect(this.upPort, this.upHost);
    const link = { client, upstream, live: true };
    this.links.push(link);
    upstream.on("error", () => client.destroy());
    client.on("data", (d) => { if (link.live) upstream.write(d); });
    upstream.on("data", (d) => { if (link.live) client.write(d); });
    upstream.on("close", () => { if (link.live) client.destroy(); });
    client.on("close", () => upstream.destroy());
  }

  cut(): void {
    this.mode = "blackhole";
    for (const link of this.links) { link.live = false; link.client.destroy(); link.upstream?.destroy(); }
    this.server.close();
  }

  blackhole(): void {
    this.mode = "blackhole";
    for (const link of this.links) { link.live = false; link.client.destroy(); link.upstream?.destroy(); }
  }

  silence(): void {
    this.mode = "blackhole";
    for (const link of this.links) link.live = false;
  }

  /** Sockets the app still holds open on this relay. */
  open(): number {
    return this.sockets.filter((s) => s.closedAt === null).length;
  }

  close(): void {
    for (const link of this.links) { link.client.destroy(); link.upstream?.destroy(); }
    this.server.close();
  }
}

async function relayToPostgres(): Promise<Relay> {
  const url = new URL(PG_URL);
  const relay = new Relay(url.hostname === "localhost" ? "127.0.0.1" : url.hostname, Number(url.port || 5432));
  await relay.start();
  return relay;
}

async function ready(port: number, path = "/__ready"): Promise<{ status: number; body: any; raw: string; ms: number }> {
  const started = performance.now();
  const reply = await request(port, "GET", path);
  return { status: reply.status, body: json(reply), raw: reply.body, ms: performance.now() - started };
}

const SYSTEM_PATHS = ["/health", "/__health", "/ready", "/__ready"];

console.log("=== Health and readiness contract (ADR-0046, health_contract.json v3) ===\n");

assert("the runner reads fixture version 3", FIXTURE.version === 3 && FIXTURE.adr === "ADR-0046");

// ── system-route-tier ────────────────────────────────────────────────────────
console.log("\n--- system-route-tier ---");
{
  const hits = join(SCRATCH, "middleware-hits.txt");
  writeFileSync(hits, "");
  await withApp({ TEST_BLOCKING_MW: "1", TEST_HITS_FILE: hits }, async ({ port }) => {
    // The middleware is live: an application path IS refused by it.
    const page = await request(port, "GET", "/some-page");
    const seenBefore = readFileSync(hits, "utf8").split("\n").filter(Boolean);
    const statuses: string[] = [];
    for (const path of SYSTEM_PATHS) statuses.push(`${path}:${(await request(port, "GET", path)).status}`);
    const seenAfter = readFileSync(hits, "utf8").split("\n").filter(Boolean);
    assert(
      "a blocking global middleware does not run on health or ready",
      page.status === 503 && seenBefore.join() === "/some-page"
        && statuses.every((s) => s.endsWith(":200")) && seenAfter.join() === "/some-page",
      `page=${page.status} statuses=${statuses.join(" ")} middleware saw=${seenAfter.join(",")}`,
    );
  });
}
for (const conflict of ["GET:/health", "POST:/__ready"]) {
  const path = conflict.slice(conflict.indexOf(":") + 1);
  const { code, output } = await bootMustFail({ TEST_CONFLICT: conflict });
  assert(
    `an exact application route on a reserved path fails startup (${conflict})`,
    code !== null && code !== 0 && output.includes(path) && output.includes("reserved")
      && !output.includes("health-contract-app: serving"),
    `exit=${code} output=${output.slice(-600)}`,
  );
}
await withApp({}, async ({ port }) => {
  const about = await request(port, "GET", "/about");
  const health = [await request(port, "GET", "/health"), await request(port, "GET", "/__health")];
  const readiness = await request(port, "GET", "/ready");
  assert(
    "a parameterised catch-all does not shadow health",
    about.body === "cms page about"
      && health.every((r) => r.status === 200 && json(r)?.status === "ok")
      && JSON.stringify(json(readiness)?.checks) === "{}",
    `about=${about.body} health=${health.map((r) => r.body).join(" | ")} ready=${readiness.body}`,
  );
  // The request path tolerates a trailing slash, as the router does.
  const slashed = await request(port, "GET", "/health/");
  assert("a trailing slash on the request still reaches the probe", slashed.status === 200 && json(slashed)?.status === "ok",
    `${slashed.status} ${slashed.body}`);
});

// ── strict-path-validation ───────────────────────────────────────────────────
console.log("\n--- strict-path-validation ---");
function refusal(env: Record<string, string>): string {
  try { resolveSystemPaths(env); return ""; } catch (err) { return err instanceof SystemRouteError ? err.message : `not a SystemRouteError: ${err}`; }
}
{
  const accepted: string[] = [];
  for (const variable of ["TINA4_HEALTH_PATH", "TINA4_READINESS_PATH"]) {
    for (const value of FIXTURE.path_validation.invalid as string[]) {
      if (!refusal({ [variable]: value }).includes(variable)) accepted.push(`${variable}=${JSON.stringify(value)}`);
    }
  }
  assert("every invalid path in the fixture is refused", accepted.length === 0, `accepted: ${accepted.join(", ")}`);
}
{
  const refused: string[] = [];
  for (const value of FIXTURE.path_validation.valid as string[]) {
    try {
      if (resolveSystemPaths({ TINA4_HEALTH_PATH: value }).health !== value) refused.push(`health ${value}`);
      if (value !== "/__health" && resolveSystemPaths({ TINA4_READINESS_PATH: value }).ready !== value) refused.push(`ready ${value}`);
    } catch (err) {
      refused.push(`${value}: ${(err as Error).message}`);
    }
  }
  assert("every valid path in the fixture is accepted", refused.length === 0, refused.join("; "));
}
{
  const allowed = (FIXTURE.path_validation.collisions as Array<Record<string, string>>)
    .filter((env) => refusal(env) === "").map((env) => JSON.stringify(env));
  assert("a colliding readiness path is refused", allowed.length === 0, `allowed: ${allowed.join(", ")}`);
  const refusedOverlaps = (FIXTURE.path_validation.allowed_overlaps as Array<Record<string, string>>)
    .filter((env) => refusal(env) !== "").map((env) => JSON.stringify(env));
  assert("an alias named as its own primary is allowed", refusedOverlaps.length === 0, refusedOverlaps.join(", "));
  assert("an empty path variable selects the default",
    resolveSystemPaths({ TINA4_HEALTH_PATH: "", TINA4_READINESS_PATH: "" }).health === FIXTURE.paths.default
      && resolveSystemPaths({ TINA4_READINESS_PATH: "" }).ready === FIXTURE.paths.readiness_default);
}
{
  const { code, output } = await bootMustFail({ TINA4_HEALTH_PATH: "/health/" });
  assert("an invalid health path fails startup", code !== null && code !== 0 && output.includes("TINA4_HEALTH_PATH")
    && !output.includes("health-contract-app: serving"), `exit=${code} output=${output.slice(-600)}`);
  const colliding = await bootMustFail({ TINA4_READINESS_PATH: "/health" });
  assert("a colliding readiness path fails startup", colliding.code !== null && colliding.code !== 0
    && colliding.output.includes("TINA4_READINESS_PATH"), `exit=${colliding.code} output=${colliding.output.slice(-600)}`);
}
await withApp({}, async ({ port }) => {
  const primary = await request(port, "GET", "/from-dotenv");
  const oldDefault = await request(port, "GET", "/__health");
  const alias = await request(port, "GET", "/health");
  assert(
    "a dotenv health path is honoured",
    primary.status === 200 && json(primary)?.status === "ok"
      // The default primary path is no longer a system path: the catch-all answers it.
      && oldDefault.body === "cms page __health"
      && json(alias)?.status === "ok",
    `primary=${primary.status} ${primary.body} __health=${oldDefault.body} alias=${alias.body}`,
  );
}, "TINA4_HEALTH_PATH=/from-dotenv\n");
await withApp({ TINA4_HEALTH_PATH: "/from-os" }, async ({ port }) => {
  const os = await request(port, "GET", "/from-os");
  const dotenv = await request(port, "GET", "/from-dotenv");
  assert("the OS health path wins over the dotenv one", json(os)?.status === "ok" && dotenv.body === "cms page from-dotenv",
    `os=${os.body} dotenv=${dotenv.body}`);
}, "TINA4_HEALTH_PATH=/from-dotenv\n");

// ── transport-headers-and-methods ────────────────────────────────────────────
console.log("\n--- transport-headers-and-methods ---");
{
  const hits = join(SCRATCH, "transport-hits.txt");
  writeFileSync(hits, "");
  const transport = FIXTURE.transport;
  // CORS is ON for this app and every probe request is cross-origin: a system
  // path is never given CORS headers (the fixture's system-route-tier
  // consumers), so a probe that reached the CORS stage - a refused method that
  // was answered and then fell through, say - shows up as an Access-Control-*
  // header even when the status is still right.
  const ORIGIN = "http://probe.example";
  const corsHeaders = (r: Reply): string[] => Object.keys(r.headers).filter((h) => h.startsWith("access-control-"));
  await withApp({ TEST_BLOCKING_MW: "1", TEST_HITS_FILE: hits, TINA4_CORS_ORIGINS: ORIGIN }, async ({ port }) => {
    const wrong: string[] = [];
    for (const path of SYSTEM_PATHS) {
      for (const method of transport.success_methods as string[]) {
        // An If-None-Match a cache might send must never turn into a 304.
        for (const conditional of [{}, { "If-None-Match": "*" }]) {
          const r = await request(port, method, path, { ...conditional, Origin: ORIGIN });
          if (r.status !== 200) wrong.push(`${method} ${path} ${JSON.stringify(conditional)} -> ${r.status}`);
          if (corsHeaders(r).length > 0) wrong.push(`${method} ${path}: CORS ${corsHeaders(r)}`);
          for (const [name, value] of Object.entries(transport.required_headers as Record<string, string>)) {
            if (r.headers[name.toLowerCase()] !== value) wrong.push(`${method} ${path}: ${name}=${r.headers[name.toLowerCase()]}`);
          }
          for (const name of transport.forbidden_headers as string[]) {
            if (r.headers[name.toLowerCase()] !== undefined) wrong.push(`${method} ${path}: has ${name}`);
          }
          if (!String(r.headers["content-type"] ?? "").startsWith(transport.content_type)) {
            wrong.push(`${method} ${path}: content-type ${r.headers["content-type"]}`);
          }
        }
      }
    }
    assert("get and head carry no store and no validators", wrong.length === 0, wrong.join("; "));

    const headWrong: string[] = [];
    for (const path of SYSTEM_PATHS) {
      const g = await request(port, "GET", path);
      const h = await request(port, "HEAD", path);
      if (h.status !== g.status || h.body !== "" || h.headers["content-type"] !== g.headers["content-type"]) {
        headWrong.push(`${path}: GET ${g.status} ${g.headers["content-type"]} / HEAD ${h.status} ${h.headers["content-type"]} body=${JSON.stringify(h.body)}`);
      }
    }
    assert("head has no body", headWrong.length === 0, headWrong.join("; "));

    const optionsWrong: string[] = [];
    for (const path of SYSTEM_PATHS) {
      const r = await request(port, "OPTIONS", path, { Origin: ORIGIN });
      if (r.status !== transport.options.status || r.headers.allow !== transport.options.allow || corsHeaders(r).length > 0) {
        optionsWrong.push(`${path}: ${r.status} allow=${r.headers.allow} cors=${corsHeaders(r)}`);
      }
    }
    assert("options answers 204 with allow", optionsWrong.length === 0, optionsWrong.join("; "));

    const refusedWrong: string[] = [];
    for (const path of SYSTEM_PATHS) {
      for (const method of transport.refused_methods as string[]) {
        const r = await request(port, method, path, { Origin: ORIGIN });
        if (r.status !== transport.refused_status || r.headers.allow !== transport.options.allow || corsHeaders(r).length > 0) {
          refusedWrong.push(`${method} ${path}: ${r.status} allow=${r.headers.allow} cors=${corsHeaders(r)}`);
        }
      }
    }
    const fellThrough = readFileSync(hits, "utf8");
    // The CORS stage is live for an application path, so "no CORS header on a
    // probe" above is a real negative, not a policy that never fires.
    const appPage = await request(port, "GET", "/some-page", { Origin: ORIGIN });
    assert("other methods answer 405 with allow",
      refusedWrong.length === 0 && fellThrough === "" && appPage.headers["access-control-allow-origin"] === ORIGIN,
      `${refusedWrong.join("; ")} middleware saw: ${JSON.stringify(fellThrough)} `
        + `app page ACAO=${appPage.headers["access-control-allow-origin"]}`);
  });
}

// ── monotonic-uptime ─────────────────────────────────────────────────────────
console.log("\n--- monotonic-uptime ---");
await withApp({}, async ({ port }) => {
  const seen: number[] = [];
  let shapeOk = true;
  for (let round = 0; round < 3; round++) {
    for (const path of ["/health", "/__ready", "/__health", "/ready"]) {
      const uptime = json(await request(port, "GET", path))?.uptime;
      if (typeof uptime !== "number" || uptime < 0 || Math.round(uptime * 100) / 100 !== uptime) shapeOk = false;
      seen.push(uptime);
    }
  }
  await sleep(1100);
  seen.push(json(await request(port, "GET", "/health"))?.uptime);
  const sorted = [...seen].sort((a, b) => a - b);
  assert("uptime never decreases across requests",
    shapeOk && seen.join() === sorted.join() && seen[seen.length - 1] - seen[0] >= 1.0, `uptimes=${seen.join(",")}`);
});
await withApp({}, async ({ port }) => {
  await sleep(1200);
  const before = json(await request(port, "GET", "/health"))?.uptime;
  const registered = await request(port, "GET", "/register-more");
  const late = await request(port, "GET", "/late/3");
  const after = json(await request(port, "GET", "/health"))?.uptime;
  assert("registering routes does not reset uptime",
    registered.body === "registered" && late.body === "late 3" && before >= 1.0 && after >= before,
    `before=${before} after=${after} register=${registered.body} late=${late.body}`);
});

// ── readiness-endpoint ───────────────────────────────────────────────────────
console.log("\n--- readiness-endpoint ---");
await withApp({}, async ({ port }) => {
  const { status, body } = await ready(port);
  assert("no checks is ready with an empty checks object",
    status === 200 && JSON.stringify(Object.keys(body ?? {})) === JSON.stringify(FIXTURE.readiness_body.keys)
      && body.status === "ok" && JSON.stringify(body.checks) === "{}" && body.framework === FIXTURE.body.framework.nodejs,
    `${status} ${JSON.stringify(body)}`);
});
await withApp({ TEST_READY_MODES: "pass,async" }, async ({ port }) => {
  const { status, body } = await ready(port);
  const states = Object.fromEntries(Object.entries(body?.checks ?? {}).map(([n, c]: [string, any]) => [n, c.status]));
  assert("a passing check is ready", status === 200 && body.status === "ok"
    && JSON.stringify(states) === JSON.stringify({ alpha: "ok", epsilon: "ok" }), `${status} ${JSON.stringify(body)}`);
});
await withApp({ TEST_READY_MODES: "pass,fail" }, async ({ port }) => {
  const { status, body } = await ready(port);
  assert("a failing check is not ready", status === 503 && body.status === "error"
    && body.checks.beta?.status === "error" && body.checks.alpha?.status === "ok", `${status} ${JSON.stringify(body)}`);
});
await withApp({ TEST_READY_MODES: "throw" }, async ({ port }) => {
  const { status, body } = await ready(port);
  assert("a throwing check is not ready", status === 503 && body.checks.gamma?.status === "error", `${status} ${JSON.stringify(body)}`);
});
await withApp({ TEST_READY_MODES: "malformed" }, async ({ port }) => {
  const { status, body } = await ready(port);
  assert("a malformed result is not ready", status === 503 && body.checks.delta?.status === "error", `${status} ${JSON.stringify(body)}`);
});
await withApp({ TEST_READY_MODES: "throw,malformed,fail,pass" }, async ({ port }) => {
  const { status, body, raw } = await ready(port);
  const problems: string[] = [];
  if (status !== 503) problems.push(`status ${status}`);
  if (JSON.stringify(Object.keys(body ?? {})) !== JSON.stringify(FIXTURE.readiness_body.keys)) problems.push(`keys ${Object.keys(body ?? {})}`);
  // Sorted on the WIRE: the raw text order, not a re-parsed object's.
  const order = ["alpha", "beta", "delta", "gamma"].map((n) => raw.indexOf(`"${n}"`));
  if (order.some((i) => i < 0) || order.join() !== [...order].sort((a, b) => a - b).join()) problems.push(`order ${raw}`);
  for (const [name, check] of Object.entries(body?.checks ?? {}) as Array<[string, any]>) {
    if (JSON.stringify(Object.keys(check)) !== JSON.stringify(FIXTURE.readiness_body.check_keys)) problems.push(`${name} keys`);
    if (!FIXTURE.readiness_body.check_status_values.includes(check.status)) problems.push(`${name} status`);
    if (!Number.isInteger(check.latency_ms) || check.latency_ms < 0) problems.push(`${name} latency ${check.latency_ms}`);
  }
  for (const secret of ["hunter2", "db.internal", "Error", "at "]) {
    if (raw.includes(secret)) problems.push(`leaked ${secret}`);
  }
  assert("the readiness body is exact sorted and redacted", problems.length === 0, `${problems.join("; ")} ${raw}`);
  const liveness = [await request(port, "GET", "/health"), await request(port, "GET", "/__health")];
  assert("a failed readiness leaves liveness at 200",
    liveness.every((r) => r.status === 200 && json(r)?.status === "ok"), liveness.map((r) => `${r.status} ${r.body}`).join(" | "));
});
await withApp({ TINA4_READINESS_PATH: "/ops/ready", TEST_READY_MODES: "fail" }, async ({ port }) => {
  const answers = [await ready(port, "/ops/ready"), await ready(port, "/ready")];
  const oldDefault = await request(port, "GET", "/__ready");
  assert("the custom readiness path and ready alias both answer",
    answers.every((a) => a.status === 503 && a.body?.checks?.beta?.status === "error") && oldDefault.body === "cms page __ready",
    `${answers.map((a) => `${a.status} ${a.raw}`).join(" | ")} __ready=${oldDefault.body}`);
});
await withApp({ TINA4_DEBUG: "true" }, async ({ port }) => {
  const { status, body } = await ready(port);
  assert("the debug readiness body also carries the version",
    status === 200 && JSON.stringify(Object.keys(body ?? {})) === JSON.stringify(FIXTURE.readiness_body.debug_keys)
      && body.version === PACKAGE_VERSION, `${status} ${JSON.stringify(body)}`);
});

// ── readiness-registry (the registry itself; no I/O to stand in for) ─────────
console.log("\n--- readiness-registry ---");
{
  Readiness._reset();
  Readiness.register("database", () => true);
  let message = "";
  try { Readiness.register("database", () => false); } catch (err) { message = (err as Error).message; }
  assert("a duplicate name fails registration", message.includes("already registered"), message);

  Readiness._reset();
  const accepted = (FIXTURE.readiness.invalid_names as string[]).filter((name) => {
    try { Readiness.register(name, () => true); return true; } catch { return false; }
  });
  for (const name of FIXTURE.readiness.valid_names as string[]) Readiness.register(name, () => true);
  const listed = Readiness.list().map((c) => c.name).join();
  assert("an invalid name fails registration",
    accepted.length === 0 && listed === [...FIXTURE.readiness.valid_names].sort().join(), `accepted=${accepted} listed=${listed}`);

  Readiness._reset();
  Readiness._registerFramework("database", () => true);
  const removed = Readiness.unregister("database");
  Readiness._registerFramework("database", () => true);
  assert("unregister downgrades a check", removed && Readiness.list().length === 0, JSON.stringify(Readiness.list()));

  Readiness._reset();
  Readiness._registerFramework("database", () => true);
  Readiness.register("payments", () => true);
  Readiness.clearApplicationChecks();
  assert("clearing application checks keeps framework checks",
    JSON.stringify(Readiness.list()) === JSON.stringify([{ name: "database", owner: "framework" }]), JSON.stringify(Readiness.list()));
  Readiness._reset();
}
if (needsPostgres("an unregistered dead database no longer withdraws traffic")) {
  const relay = await relayToPostgres();
  try {
    await withApp({ TEST_READY_MODES: "dead_db,unregister_db", TEST_DEAD_URL: relay.url(PG_URL) }, async ({ port }) => {
      relay.cut();
      const { status, body } = await ready(port);
      assert("an unregistered dead database no longer withdraws traffic",
        status === 200 && JSON.stringify(body?.checks) === "{}", `${status} ${JSON.stringify(body)}`);
    });
  } finally {
    relay.close();
  }
}

// ── readiness-deadline ───────────────────────────────────────────────────────
console.log("\n--- readiness-deadline ---");
if (needsPostgres("a hanging check is bounded by the readiness timeout")) {
  // A real pg_sleep(10) against a 1.5s deadline answers at the deadline.
  await withApp({ TEST_READY_MODES: "pg_sleep", TEST_PG_URL: PG_URL, TINA4_READINESS_TIMEOUT: "1.5" }, async ({ port }) => {
    const first = await ready(port);
    const second = await ready(port); // the first sleep is still running: joined, and bounded too
    assert("a hanging check is bounded by the readiness timeout",
      first.status === 503 && first.body?.checks?.slow?.status === "error"
        && first.ms >= 1400 && first.ms < 3500 && first.body.checks.slow.latency_ms >= 1400
        && second.status === 503 && second.ms < 3500,
      `first=${first.status} ${Math.round(first.ms)}ms ${first.raw} second=${second.status} ${Math.round(second.ms)}ms`);
  });
}
{
  const accepted = (FIXTURE.readiness.timeout_invalid as string[]).filter((value) => {
    try { resolveReadinessTimeout({ TINA4_READINESS_TIMEOUT: value }); return true; } catch (err) {
      return !(err as Error).message.includes("TINA4_READINESS_TIMEOUT");
    }
  });
  assert("every invalid timeout in the fixture is refused", accepted.length === 0, `accepted: ${accepted.join(", ")}`);
  const wrong = (FIXTURE.readiness.timeout_valid as string[]).filter((value) => {
    try { return resolveReadinessTimeout({ TINA4_READINESS_TIMEOUT: value }) !== Number(value); } catch { return true; }
  });
  assert("every valid timeout in the fixture is accepted", wrong.length === 0, wrong.join(", "));
  assert("the default timeout is the fixture default",
    resolveReadinessTimeout({}) === FIXTURE.readiness.timeout_default_seconds
      && resolveReadinessTimeout({ TINA4_READINESS_TIMEOUT: "" }) === FIXTURE.readiness.timeout_default_seconds);
  const { code, output } = await bootMustFail({ TINA4_READINESS_TIMEOUT: "abc" });
  assert("an invalid readiness timeout fails startup", code !== null && code !== 0
    && output.includes("TINA4_READINESS_TIMEOUT") && !output.includes("health-contract-app: serving"),
    `exit=${code} output=${output.slice(-600)}`);
}

// ── readiness-concurrency ────────────────────────────────────────────────────
console.log("\n--- readiness-concurrency ---");
if (needsPostgres("two slow checks run concurrently")) {
  // Two real pg_sleep(1.5) checks finish in ~1.5s, not the 3s a serial run takes.
  await withApp({ TEST_READY_MODES: "two_slow", TEST_PG_URL: PG_URL, TINA4_READINESS_TIMEOUT: "5" }, async ({ port }) => {
    const { status, body, ms } = await ready(port);
    assert("two slow checks run concurrently",
      status === 200 && body?.checks?.slow_a?.status === "ok" && body?.checks?.slow_b?.status === "ok" && ms < 2600,
      `${status} ${Math.round(ms)}ms ${JSON.stringify(body)}`);
  });
}

// ── readiness-database ───────────────────────────────────────────────────────
console.log("\n--- readiness-database ---");
{
  Readiness._reset();
  const db = await Database.create(`sqlite:///${join(SCRATCH, "ready.db").replace(/\\/g, "/")}`);
  try {
    assert("an open database registers a database check",
      JSON.stringify(Readiness.list()) === JSON.stringify([{ name: "database", owner: "framework" }]), JSON.stringify(Readiness.list()));
  } finally {
    db.close();
    Readiness._reset();
  }
}
if (needsPostgres("a reachable database is ready")) {
  await withApp({ TEST_READY_MODES: "pg", TEST_PG_URL: PG_URL }, async ({ port }) => {
    const { status, body } = await ready(port);
    assert("a reachable database is ready", status === 200 && JSON.stringify(Object.keys(body?.checks ?? {})) === '["database"]'
      && body.checks.database.status === "ok", `${status} ${JSON.stringify(body)}`);
  });
}
if (needsPostgres("an unreachable database is not ready")) {
  const relay = await relayToPostgres();
  try {
    await withApp({ TEST_READY_MODES: "dead_db", TEST_DEAD_URL: relay.url(PG_URL) }, async ({ port }) => {
      const before = await ready(port);
      relay.cut();
      const after = await ready(port);
      const pgUrl = new URL(PG_URL);
      // The host, the port, the database name, the user and the driver's words
      // stay in the server log; the unauthenticated probe says only "error".
      const leaked = ["127.0.0.1", String(relay.port), pgUrl.pathname.slice(1), `"${decodeURIComponent(pgUrl.username)}"`,
        "ECONNREFUSED", "connect", "postgres"].filter((s) => s && after.raw.includes(s));
      const liveness = await request(port, "GET", "/health");
      // Liveness is not readiness: a dead database never restarts the pod.
      assert("an unreachable database is not ready",
        before.status === 200 && after.status === 503 && after.body?.checks?.database?.status === "error"
          && leaked.length === 0 && liveness.status === 200,
        `before=${before.status} ${before.raw} after=${after.status} ${after.raw} leaked=${leaked} health=${liveness.status}`);
    });
  } finally {
    relay.close();
  }
}
// ADR-0046 decision B: the probe bounds the DRIVER, not only the response. A
// blackholed reconnect and a statement that is never answered both give up at
// the deadline - the app closes its socket - instead of holding it for the
// driver default (TINA4_DATABASE_CONNECT_TIMEOUT is 10s; a pg query has none).
for (const [variant, takeAway] of [["connect", "blackhole"], ["statement", "silence"]] as const) {
  const name = `a blackholed database probe is bounded at the driver (${variant})`;
  if (!needsPostgres(name)) continue;
  const relay = await relayToPostgres();
  try {
    await withApp({ TEST_READY_MODES: "dead_db", TEST_DEAD_URL: relay.url(PG_URL), TINA4_READINESS_TIMEOUT: "1.5" }, async ({ port }) => {
      const before = await ready(port);
      relay[takeAway]();
      await sleep(200);
      const after = await ready(port);
      await sleep(1000); // well inside the 10s driver default, well past the 1.5s deadline
      const health = await request(port, "GET", "/health", {}, 5000);
      assert(name,
        before.status === 200 && after.status === 503 && after.body?.checks?.database?.status === "error"
          && after.ms < 3500 && relay.open() === 0 && health.status === 200,
        `before=${before.status} after=${after.status} ${Math.round(after.ms)}ms ${after.raw} sockets still open=${relay.open()} `
          + `of ${JSON.stringify(relay.sockets)} health=${health.status}`);
    });
  } finally {
    relay.close();
  }
}

// ── readiness-during-shutdown ────────────────────────────────────────────────
console.log("\n--- readiness-during-shutdown ---");

/**
 * One raw keep-alive HTTP/1.1 connection: the test owns every byte on it, so
 * it can hold a request half-sent across the shutdown signal.
 */
class KeepAlive {
  private buffer = Buffer.alloc(0);
  private readonly replies: Reply[] = [];
  closed = false;

  private constructor(private readonly socket: net.Socket) {
    socket.on("data", (chunk) => { this.buffer = Buffer.concat([this.buffer, chunk]); this.parse(); });
    socket.on("close", () => { this.closed = true; });
    socket.on("error", () => { /* reported as closed */ });
  }

  static open(port: number): Promise<KeepAlive> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => resolve(new KeepAlive(socket)));
      socket.once("error", reject);
    });
  }

  write(text: string): void { this.socket.write(text); }

  get(path: string): void { this.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`); }

  /** The next whole response, or null once the server closed the connection or the time ran out. */
  async next(timeoutMs = 15_000): Promise<Reply | null> {
    const deadline = Date.now() + timeoutMs;
    while (this.replies.length === 0 && !this.closed && Date.now() < deadline) await sleep(20);
    return this.replies.shift() ?? null;
  }

  close(): void { this.socket.destroy(); }

  private parse(): void {
    for (;;) {
      const head = this.buffer.indexOf("\r\n\r\n");
      if (head === -1) return;
      const lines = this.buffer.toString("latin1", 0, head).split("\r\n");
      const headers: http.IncomingHttpHeaders = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(":");
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      // Every probe answer carries Content-Length; a chunked one would stall here and fail the case.
      const end = head + 4 + Number(headers["content-length"] ?? 0);
      if (this.buffer.length < end) return;
      this.replies.push({ status: Number(lines[0].split(" ")[1]), headers, body: this.buffer.toString("utf8", head + 4, end) });
      this.buffer = this.buffer.subarray(end);
    }
  }
}

interface Drainable { port: number; log: () => string; signal: () => Promise<void>; exit: (ms: number) => Promise<number | null>; stop: () => void }

/**
 * Boot the app as ONE process (`node --import <tsx loader>`, never the tsx CLI
 * wrapper, which relays signals itself - see gracefulShutdown.test.ts) so the
 * graceful-shutdown signal reaches the server and the exit code is its own:
 * SIGTERM to its process group on POSIX, a real CTRL_BREAK_EVENT to its own
 * console group on Windows (SIGBREAK runs the same drain; test/_ctrlBreak.ts).
 */
async function serveDrainable(env: Record<string, string>): Promise<Drainable> {
  const dir = project();
  const port = await freePort();
  const logPath = join(dir, "server.log");
  const log = (): string => { try { return readFileSync(logPath, "utf8"); } catch { return ""; } };
  const argv = ["--import", TSX_LOADER_URL, APP];
  let running: Omit<Drainable, "port" | "log">;
  let exited: () => boolean;
  if (process.platform === "win32") {
    const child = await spawnBreakable([process.execPath, ...argv], { cwd: dir, logPath, env: childEnv(port, env) });
    exited = () => child.exited();
    running = {
      signal: async () => { await child.sendBreak(); },
      exit: (ms) => Promise.race([child.exit, sleep(ms).then(() => null)]),
      stop: () => child.kill(),
    };
  } else {
    const fd = openSync(logPath, "w");
    const child = spawn(process.execPath, argv, { cwd: dir, detached: true, stdio: ["ignore", fd, fd], env: childEnv(port, env) });
    closeSync(fd);
    const exit = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    exited = () => child.exitCode !== null || child.signalCode !== null;
    running = {
      signal: async () => { process.kill(-child.pid!, "SIGTERM"); },
      exit: (ms) => Promise.race([exit, sleep(ms).then(() => null)]),
      stop: () => { if (!exited()) { try { killProcessTree(child.pid!); } catch { /* already gone */ } } },
    };
  }
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !exited()) {
    if (log().includes("health-contract-app: serving")) return { port, log, ...running };
    await sleep(100);
  }
  running.stop();
  throw new Error(`the app never came up:\n${log().slice(-3000)}`);
}

{
  // ADR-0047 x ADR-0046: the moment a graceful shutdown starts, readiness
  // answers 503 (its checks not run) while an in-flight request still drains;
  // liveness stays 200. The listener stops accepting at QUIESCING, and Node's
  // quiesce also closes every keep-alive connection that is IDLE at that
  // moment (server.closeIdleConnections(), or close() would wait on it for the
  // whole budget). So a probe can see this 503 only on a connection that was
  // carrying a request when the signal landed: here the probe's request line
  // is already on the wire and its headers are not, exactly a load balancer
  // probe caught mid-send. The idle pooled connection is the other branch the
  // fixture names: it is closed, which withdraws traffic just the same.
  const name = "readiness is not ready while shutdown drains";
  const app = await serveDrainable({ TEST_READY_MODES: "pass", TINA4_SHUTDOWN_TIMEOUT: "20" });
  const probe = await KeepAlive.open(app.port);
  const idle = await KeepAlive.open(app.port);
  try {
    probe.get("/__ready");
    const first = await probe.next();
    idle.get("/health");
    const idleFirst = await idle.next();

    let slowDone = false;
    const slow = request(app.port, "GET", "/slow", {}, 30_000)
      .catch((err: Error): Reply => ({ status: 0, headers: {}, body: err.message }))
      .finally(() => { slowDone = true; });
    await sleep(800); // the slow request is now in flight
    probe.write("GET /__ready HTTP/1.1\r\n");
    await sleep(300); // the request line has arrived: this connection is not idle
    await app.signal();
    await sleep(800); // the signal has been handled; the slow request still drains
    const drainingAtProbe = !slowDone;
    probe.write("Host: 127.0.0.1\r\n\r\n");
    const during = await probe.next();
    const duringBody = during ? json(during) : null;
    probe.get("/health");
    const live = await probe.next();
    const drainingAfterProbe = !slowDone;
    const answer = await slow;
    const code = await app.exit(30_000);
    assert(name,
      first?.status === 200 && json(first)?.checks?.alpha?.status === "ok"
        && during?.status === 503
        && JSON.stringify(Object.keys(duringBody ?? {})) === JSON.stringify(FIXTURE.readiness_body.keys)
        && duringBody.status === "error" && JSON.stringify(duringBody.checks) === "{}"
        && live?.status === 200 && json(live)?.status === "ok"
        && drainingAtProbe && drainingAfterProbe
        && answer.status === 200 && answer.body === "drained" && code === 0,
      `first=${first?.status} ${first?.body} during=${during?.status} ${during?.body} health=${live?.status} ${live?.body} `
        + `in flight at probe=${drainingAtProbe}/${drainingAfterProbe} slow=${answer.status} ${answer.body} exit=${code}\n${app.log().slice(-1500)}`);
    assert("an idle keep-alive connection is closed when shutdown starts",
      idleFirst?.status === 200 && idle.closed, `first=${idleFirst?.status} closed=${idle.closed}`);
  } finally {
    probe.close();
    idle.close();
    app.stop();
  }
}

// ── readiness-rate-limit ─────────────────────────────────────────────────────
console.log("\n--- readiness-rate-limit ---");
if (needsService("a degraded rate limit provider is not ready", "redis", REDIS_URL, "TINA4_TEST_REDIS_URL")) {
  // ADR-0046 decision D x ADR-0049: a shared rate-limit provider is an
  // activated dependency. While it is unreachable the limiter fails open and
  // reports degraded, and readiness withdraws the instance. The outage is
  // REAL: the lab Redis sits behind a TCP relay, and the relay is cut. The
  // check reads the flag only, so the probe answers at once.
  const name = "a degraded rate limit provider is not ready";
  const redis = new URL(REDIS_URL);
  const relay = new Relay(redis.hostname === "localhost" ? "127.0.0.1" : redis.hostname, Number(redis.port || 6379));
  await relay.start();
  const limiterUrl = `${relay.url(REDIS_URL)}?prefix=t46-${randomBytes(4).toString("hex")}`;
  try {
    await withApp({ TINA4_RATE_LIMIT: "1000", TINA4_RATE_WINDOW: "60", TINA4_RATE_LIMIT_URL: limiterUrl }, async ({ port }) => {
      const before = await ready(port);
      const page = await request(port, "GET", "/a-page");
      relay.cut();
      await sleep(200);
      const failOpen = await request(port, "GET", "/a-page");
      const after = await ready(port);
      const health = await request(port, "GET", "/health");
      assert(name,
        before.status === 200 && before.body?.checks?.rate_limit?.status === "ok" && page.status === 200
          && failOpen.status === 200
          && after.status === 503 && after.body?.checks?.rate_limit?.status === "error" && after.ms < 1000
          && !after.raw.includes(String(relay.port)) && health.status === 200,
        `before=${before.status} ${before.raw} page=${page.status} fail-open=${failOpen.status} `
          + `after=${after.status} ${Math.round(after.ms)}ms ${after.raw} health=${health.status}`);
    });
  } finally {
    relay.close();
  }
}

// ── dockerfile-healthcheck ───────────────────────────────────────────────────
console.log("\n--- dockerfile-healthcheck ---");
{
  // Built and watched to reach healthy on Docker before this was claimed (see
  // the PR); this case keeps every shipped Dockerfile on the contract.
  const shipped: Array<[string, string]> = [
    ["Dockerfile", readFileSync(join(REPO, "Dockerfile"), "utf8")],
    ["tina4nodejs init scaffold", SCAFFOLD_DOCKERFILE],
  ];
  const problems: string[] = [];
  for (const [label, text] of shipped) {
    const lines = text.replace(/\\\r?\n/g, " ").split(/\r?\n/).map((l) => l.trim());
    const checks = lines.filter((l) => /^HEALTHCHECK\b/i.test(l));
    if (checks.length !== 1) { problems.push(`${label}: ${checks.length} HEALTHCHECK instructions`); continue; }
    const check = checks[0];
    if (!check.includes("/health") || check.includes("/__health")) problems.push(`${label}: not on /health`);
    if (/\b(curl|wget)\b/.test(check)) problems.push(`${label}: shells out to curl/wget`);
    if (!/CMD \["node"/.test(check)) problems.push(`${label}: not the image's own node`);
    for (const option of ["--interval=30s", "--timeout=3s", "--start-period=10s", "--retries=3"]) {
      if (!check.includes(option)) problems.push(`${label}: missing ${option}`);
    }
    const clientTimeouts = [...check.matchAll(/(?:setTimeout\([^,]+,|timeout:)\s*(\d+)/g)].map((m) => Number(m[1]));
    if (clientTimeouts.length === 0 || clientTimeouts.some((ms) => ms >= 3000)) problems.push(`${label}: client timeout ${clientTimeouts} not under 3s`);
    if (!/statusCode>=200&&r\.statusCode<300\?0:1/.test(check)) problems.push(`${label}: does not exit 0 only on a 2xx`);
  }
  assert("every shipped dockerfile has one healthcheck on health", problems.length === 0, problems.join("; "));
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);
process.exit(fail > 0 ? 1 : 0);
