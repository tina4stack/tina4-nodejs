/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Middleware hook-result contract - the Node runner for middleware_contract.json
 * (Feature 33, ADR-0045 as amended 2026-12-08). A byte-identical copy of the
 * fixture lives in test/fixtures/.
 *
 * The fixture is executable data. The child app READS the same file and, for
 * every scope and case, registers GET /mw/<scope>/<case id> with the probe
 * middleware between two witness middlewares. The probe applies the case's
 * `given` in place and returns what the case names; this runner sends one real
 * HTTP request per case and scope and asserts the case's `then`.
 *
 * NO MOCKS: a REAL startServer() in a child process, real HTTP over a real
 * socket, and the child's REAL stdout, where Log writes.
 *
 * Run with: npx tsx test/middlewareContract.test.ts
 */
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

interface Case {
  id: string;
  name: string;
  given: { phase: string; returns: string };
  then: {
    status: number; body?: string; json_body?: unknown; json_code?: string; location?: string;
    header_values?: Record<string, string>; headers_present?: string[]; headers_absent?: string[];
    logged?: boolean; log_contains?: string; cookies_present?: string[];
  };
}

const REPO = resolve(import.meta.dirname, "..");
const FIXTURE_PATH = join(import.meta.dirname, "fixtures", "middleware_contract.json");
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
const SCOPES: string[] = FIXTURE.scopes;
const CASES = new Map<string, Case>();
for (const inv of FIXTURE.invariants) for (const c of inv.cases) CASES.set(c.id, c);
const PROBE_CLASS: Record<string, string> = { route: "RouteProbe", global: "GlobalProbe", pre_match: "PreMatchProbe" };

const TEST_DIR = mkdtempSync(join(tmpdir(), "tina4-mw-contract-"));
mkdirSync(join(TEST_DIR, "src/routes"), { recursive: true });
writeFileSync(join(TEST_DIR, "package.json"), '{"type":"module"}');
writeFileSync(join(TEST_DIR, "server.ts"), `
import { readFileSync } from "node:fs";
import { ServerResponse } from "node:http";
import { startServer, get, Router, createResponse } from ${JSON.stringify(pathToFileURL(join(REPO, "packages/core/src/index.ts")).href)};

const fixture = JSON.parse(readFileSync(process.env.MW_FIXTURE as string, "utf8"));
const cases = new Map<string, any>();
for (const inv of fixture.invariants) for (const c of inv.cases) cases.set(c.id.toLowerCase(), c);

function act(phase: string, scope: string, req: any, res: any): unknown {
  const prefix = "/mw/" + scope + "/";
  const path = String(req.path ?? "");
  const kase = path.startsWith(prefix) ? cases.get(path.slice(prefix.length)) : undefined;
  if (kase && phase === "before" && kase.given.before_returns === "false") return false;
  if (!kase || kase.given.phase !== phase) return undefined;
  const given = kase.given;
  const sets = given.sets ?? {};
  if (sets.status !== undefined) res.status(sets.status);
  if (sets.text !== undefined) res.text(sets.text);
  if (sets.header !== undefined) res.header(sets.header[0], sets.header[1]);
  switch (given.returns) {
    case "nothing": return undefined;
    case "pair": return [req, res];
    case "foreign_pair": return [req, createResponse(new ServerResponse(req))];
    case "false": return false;
    case "true": return true;
    case "text": return "nope";
    case "own_response": return res;
    case "response": {
      // Node has one response builder per request: the replacement is it.
      const spec = given.response;
      res.text(spec.text, spec.status);
      if (spec.location) res.header("Location", spec.location);
      return res;
    }
  }
  throw new Error("unknown returns: " + given.returns);
}

function probe(scope: string, preMatch = false): any {
  const cls: any = class {
    static beforeProbe(req: any, res: any) { return act("before", scope, req, res); }
    static afterProbe(req: any, res: any) { return act("after", scope, req, res); }
  };
  if (preMatch) cls.preMatch = true;
  return cls;
}

function witness(scope: string, n: number, preMatch = false): any {
  const cls: any = class {
    static beforeWitness(req: any, res: any) {
      if (String(req.path ?? "").startsWith("/mw/" + scope + "/")) res.header("X-W" + n + "-Before", "1");
      return undefined;
    }
    static afterWitness(req: any, res: any) {
      if (String(req.path ?? "").startsWith("/mw/" + scope + "/")) res.header("X-W" + n + "-After", "1");
      return undefined;
    }
  };
  if (preMatch) cls.preMatch = true;
  return cls;
}

const named = (cls: any, name: string) => Object.defineProperty(cls, "name", { value: name });
const RouteProbe = named(probe("route"), "RouteProbe");
const RouteW1 = named(witness("route", 1), "RouteW1");
const RouteW2 = named(witness("route", 2), "RouteW2");
for (const cls of [
  named(witness("global", 1), "GlobalW1"), named(probe("global"), "GlobalProbe"), named(witness("global", 2), "GlobalW2"),
  named(witness("pre_match", 1, true), "PreMatchW1"), named(probe("pre_match", true), "PreMatchProbe"),
  named(witness("pre_match", 2, true), "PreMatchW2"),
]) Router.use(cls);

const handler = async (req: any, res: any) => {
  res.header("X-Handler", "ran");
  const extra = cases.get(String(req.path ?? "").split("/").pop())?.given?.handler_sets ?? {};
  if (extra.header) res.header(extra.header[0], extra.header[1]);
  if (extra.cookie) res.cookie(extra.cookie[0], extra.cookie[1]);
  if (extra.content_disposition) res.header("Content-Disposition", extra.content_disposition);
  return res.json({ handler: "ran" }, 200);
};
for (const id of cases.keys()) {
  get("/mw/route/" + id, handler, [RouteW1, RouteProbe, RouteW2]);
  get("/mw/global/" + id, handler);
  get("/mw/pre_match/" + id, handler);
}

await startServer({ port: Number(process.env.PORT), basePath: ${JSON.stringify(TEST_DIR)} });
console.log("TEST-SERVER-READY");
`);

interface Reply { status: number; headers: http.IncomingHttpHeaders; raw: string[]; body: string }

async function boot(): Promise<{ port: number; child: ChildProcess; output: () => string }> {
  const port = await freePort();
  const childEnv: Record<string, string | undefined> = {
    ...process.env, PORT: String(port), TINA4_DEBUG: "false", TINA4_RATE_LIMIT: "100000",
    TINA4_OVERRIDE_CLIENT: "true", TINA4_NO_AI_PORT: "true", TINA4_NO_BROWSER: "true",
    TINA4_LOG_LEVEL: "DEBUG", MW_FIXTURE: FIXTURE_PATH,
  };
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

function getPath(port: number, path: string): Promise<Reply> {
  return new Promise((done, reject) => {
    const request = http.request({ hostname: "127.0.0.1", port, path, method: "GET", headers: { Accept: "application/json" } }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => done({ status: response.statusCode ?? 0, headers: response.headers, raw: response.rawHeaders, body }));
    });
    request.on("error", reject);
    request.end();
  });
}

/** Every value sent under `name` (case-insensitive), from the raw header list. */
function values(reply: Reply, name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < reply.raw.length; i += 2) if (reply.raw[i].toLowerCase() === name.toLowerCase()) out.push(reply.raw[i + 1]);
  return out;
}

const server = await boot();

/** Run one case at every scope; returns the list of mismatches (empty = pass). */
async function runCase(id: string): Promise<string[]> {
  const kase = CASES.get(id)!;
  const then = kase.then;
  const problems: string[] = [];
  for (const scope of SCOPES) {
    const where = `${id} [${scope}]`;
    const reply = await getPath(server.port, `/mw/${scope}/${id.toLowerCase()}`);
    const one = (name: string): string | undefined => {
      const all = values(reply, name);
      if (all.length > 1) problems.push(`${where}: ${name} sent ${all.length} times`);
      return all[0];
    };
    if (reply.status !== then.status) problems.push(`${where}: status ${reply.status} ${reply.body.slice(0, 120)}`);
    if (then.body !== undefined && reply.body !== then.body) problems.push(`${where}: body ${JSON.stringify(reply.body)}`);
    if (then.json_body !== undefined && JSON.stringify(JSON.parse(reply.body || "null")) !== JSON.stringify(then.json_body)) {
      problems.push(`${where}: json ${reply.body}`);
    }
    if (then.json_code !== undefined) {
      let envelope: any = {};
      try { envelope = JSON.parse(reply.body); } catch { /* reported below */ }
      if (envelope.code !== then.json_code || envelope.status !== then.status) problems.push(`${where}: envelope ${reply.body}`);
    }
    if (then.location !== undefined && one("location") !== then.location) problems.push(`${where}: location ${one("location")}`);
    for (const [name, value] of Object.entries(then.header_values ?? {})) {
      if (one(name) !== value) problems.push(`${where}: ${name}=${one(name)}`);
    }
    for (const name of then.headers_present ?? []) if (one(name) === undefined) problems.push(`${where}: missing ${name}`);
    for (const name of then.headers_absent ?? []) if (one(name) !== undefined) problems.push(`${where}: present ${name}`);
    const cookieNames = values(reply, "set-cookie").map((v) => v.split("=", 1)[0].trim());
    for (const name of then.cookies_present ?? []) {
      if (!cookieNames.includes(name)) problems.push(`${where}: no Set-Cookie for ${name}`);
    }
    if (then.logged) {
      await new Promise((settle) => setTimeout(settle, 100));
      const hook = kase.given.phase === "before" ? "beforeProbe" : "afterProbe";
      const wanted = `${PROBE_CLASS[scope]}.${hook}${then.log_contains ? ` ${then.log_contains}` : ""}`;
      if (!server.output().includes(wanted)) problems.push(`${where}: the log does not name ${wanted}`);
    }
  }
  return problems;
}

async function check(id: string, name: string): Promise<void> {
  const problems = await runCase(id);
  assert(`${id} ${name}`, problems.length === 0, problems.join("; "));
}

console.log("=== Middleware hook-result contract (middleware_contract.json) ===");

try {
  {
    const source = readFileSync(import.meta.filename, "utf8").toLowerCase();
    const missing = [...CASES.keys()].filter((id) => !source.includes(id.toLowerCase()));
    assert("the fixture copy is the shared contract",
      missing.length === 0 && CASES.size === 24 && JSON.stringify(SCOPES) === '["route","global","pre_match"]'
        && FIXTURE._comment.join("\n").includes("tina4-nodejs/test/fixtures/middleware_contract.json"),
      `missing=${JSON.stringify(missing)}`);
  }

  // ── before-hook-result-table ─────────────────────────────────────────────
  await check("MW-B01", "a before hook that returns a response answers with it and the handler never runs");
  await check("MW-B02", "a before hook that returns a redirect response sends it with its location");
  await check("MW-B03", "a before hook that returns false on an untouched response sends the canonical 403");
  await check("MW-B04", "a before hook that returns false keeps the response it set");
  await check("MW-B05", "a before hook that returns nothing continues to the handler");
  await check("MW-B06", "a before hook that returns the request and response pair continues to the handler");
  await check("MW-B07", "a before hook that leaves a 401 and returns nothing stops the chain");
  await check("MW-B08", "a before hook that leaves a 401 and returns the pair stops the chain");
  await check("MW-B09", "a before hook that leaves exactly 400 stops the chain");
  await check("MW-B10", "a before hook that leaves a status below 400 continues to the handler");
  await check("MW-B11", "a before hook that returns true is a protocol error and a clean 500");
  await check("MW-B12", "a before hook that returns a string is a protocol error and a clean 500");
  await check("MW-B13", "a before hook that returns a pair of other objects is a protocol error and a clean 500");
  await check("MW-B14", "a before hook that leaves a bare 401 with no body stops the chain");

  // ── after-hook-result-table ──────────────────────────────────────────────
  await check("MW-A01", "an after hook that returns a response replaces it and the after chain continues");
  await check("MW-A02", "an after hook that returns nothing keeps the response and the after chain continues");
  await check("MW-A03", "an after hook that returns false is a protocol error, a clean 500, and the after chain continues");
  await check("MW-A04", "an after hook that returns the request and response pair keeps the response, logs a warning, and the after chain continues");
  await check("MW-A05", "an after hook that returns true is a protocol error, a clean 500, and the after chain continues");
  await check("MW-A06", "an after hook that leaves a 401 does not stop the after chain");
  await check("MW-A07", "an after hook that returns the response it was given keeps the after chain going");
  await check("MW-A08", "an after hook replaces the response after its own before hook refused");
  await check("MW-A09", "a clean 500 from an after hook keeps the fields the request set and drops the failed body's");
  await check("MW-A10", "an after hook that returns a pair with another response is a protocol error, a clean 500, and the after chain continues");
} finally {
  server.child.kill("SIGKILL");
  try { rmSync(TEST_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
