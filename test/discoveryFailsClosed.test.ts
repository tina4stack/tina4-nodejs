/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * ADR-0112 (tina4-python#336): a file that fails to load at boot stops a
 * production start instead of the server answering without it.
 *
 * Before: a route file that threw on import was logged and marked and the
 * server served the rest; a model file that threw was logged with no marker.
 * Now, outside debug, startServer() exits 1 naming the file and the switch; a
 * production cluster stops instead of re-forking workers that can only fail
 * the same way; debug keeps skip-and-log; TINA4_STRICT_DISCOVER overrides;
 * a re-discovery pass never throws.
 *
 * NO MOCKS: real projects on disk, a REAL startServer() in a child process,
 * real HTTP.
 *
 * Run with: npx tsx test/discoveryFailsClosed.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { freePort } from "./freePort.ts";
import { discoverRoutes, DiscoveryError } from "../packages/core/src/routeDiscovery.ts";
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

const REPO = resolve(import.meta.dirname, "..");
const SERVER_URL = pathToFileURL(join(REPO, "packages/core/src/index.ts")).href;
// An absolute loader URL, not a bare "tsx": a cluster worker inherits the
// parent's --import and starts in the project directory, where a bare "tsx"
// cannot be resolved.
const TSX_LOADER = pathToFileURL(join(REPO, "node_modules/tsx/dist/loader.mjs")).href;
const roots: string[] = [];
const children: ChildProcess[] = [];

const PING = `export default async function (_req: any, res: any) { return res.json({ ok: true }); }\n`;
const GUARD = `// An import-time boot guard: the app must not serve without REQUIRED_SECRET.
if (!process.env.REQUIRED_SECRET) throw new Error("Refusing to boot: REQUIRED_SECRET is not set");
export default async function (_req: any, res: any) { return res.json({ guarded: true }); }
`;
const BROKEN_MODEL = `throw new Error("model import failed");\nexport default class Broken {}\n`;

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "tina4-discover-336-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  for (const [rel, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), source);
  }
  writeFileSync(join(root, "server.ts"), `
import { startServer } from ${JSON.stringify(SERVER_URL)};
process.chdir(${JSON.stringify(root)});
await startServer({ port: Number(process.env.PORT), host: "127.0.0.1", basePath: ${JSON.stringify(root)} });
console.log("TEST-SERVER-READY");
`);
  return root;
}

interface Boot { child: ChildProcess; port: number; out: () => string }

async function boot(root: string, env: Record<string, string>): Promise<Boot> {
  const port = await freePort();
  const childEnv: Record<string, string | undefined> = {
    ...process.env, PORT: String(port), TINA4_NO_BROWSER: "true", TINA4_NO_AI_PORT: "true",
    TINA4_OVERRIDE_CLIENT: "true", TINA4_SECRET: "tina4-nodejs-test-suite-secret-0123456789abcdef",
    ...env,
  };
  delete childEnv.REQUIRED_SECRET;
  if (!("TINA4_STRICT_DISCOVER" in env)) delete childEnv.TINA4_STRICT_DISCOVER;
  if (!("TINA4_PRODUCTION" in env)) delete childEnv.TINA4_PRODUCTION;
  delete childEnv.TINA4_DATABASE_URL;
  const child = spawn(process.execPath, ["--import", TSX_LOADER, join(root, "server.ts")], {
    cwd: REPO, env: childEnv as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  child.stdout!.on("data", (c) => { out += c; });
  child.stderr!.on("data", (c) => { out += c; });
  return { child, port, out: () => out };
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.setTimeout(300);
    socket.once("connect", () => { socket.destroy(); done(true); });
    socket.once("timeout", () => { socket.destroy(); done(false); });
    socket.once("error", () => done(false));
  });
}

/**
 * Wait for the child to exit; resolve [exit code, served?]. A cluster primary
 * returns from startServer() at once (its workers bind the port), so for it
 * only the port says whether anything is served.
 */
async function runToExit(b: Boot, timeoutMs = 60000, readyMeansServed = true): Promise<[number | null, boolean]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (b.child.exitCode !== null) return [b.child.exitCode, false];
    if ((readyMeansServed && b.out().includes("TEST-SERVER-READY")) || await servesOurApp(b.port)) return [null, true];
    await new Promise((r) => setTimeout(r, 100));
  }
  return [null, false];
}

/**
 * Whether OUR app answers on the port - its /ping route - not merely whether
 * the port accepts. On Windows a free 127.0.0.1 port can still be held by
 * another process listening on 0.0.0.0 (an orphan from an earlier test), so a
 * bare connect would count someone else's server as ours.
 */
async function servesOurApp(port: number): Promise<boolean> {
  if (!(await portOpen(port))) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/ping`, { signal: AbortSignal.timeout(1000) });
    const body = await res.text();
    return res.status === 200 && body.includes('"ok":true');
  } catch {
    return false;
  }
}

async function waitReady(b: Boot, timeoutMs = 60000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (b.out().includes("TEST-SERVER-READY")) return true;
    if (b.child.exitCode !== null) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function status(port: number, path: string): Promise<number> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  await res.text();
  return res.status;
}

try {
  console.log("\n  ADR-0112: boot discovery fails closed in production\n");

  {
    const root = project({ "src/routes/ping/get.ts": PING, "src/routes/guard/get.ts": GUARD });
    const b = await boot(root, { TINA4_DEBUG: "false" });
    const [code, served] = await runToExit(b);
    assert("production: a route file that throws on import never opens the port", !served, b.out());
    assert("production: the process exits 1", code === 1, `code=${code}\n${b.out()}`);
    assert("production: the refusal names the file", b.out().includes("guard"), b.out());
    assert("production: the refusal names the cause", b.out().includes("REQUIRED_SECRET is not set"));
    assert("production: the refusal names the switch", b.out().includes("TINA4_STRICT_DISCOVER"));
  }

  {
    const root = project({ "src/routes/ping/get.ts": PING, "src/orm/Broken.ts": BROKEN_MODEL });
    const b = await boot(root, { TINA4_DEBUG: "false" });
    const [code, served] = await runToExit(b);
    assert("production: a model file that throws on import stops the boot", !served && code === 1, `code=${code}\n${b.out()}`);
    assert("production: the model refusal names the file", b.out().includes("Broken.ts"), b.out());
  }

  {
    const root = project({ "src/routes/ping/get.ts": PING, "src/routes/guard/get.ts": GUARD, "src/orm/Broken.ts": BROKEN_MODEL });
    const b = await boot(root, { TINA4_DEBUG: "true" });
    const ready = await waitReady(b);
    assert("debug: the server still starts", ready, b.out());
    if (ready) assert("debug: the other routes serve", (await status(b.port, "/ping")) === 200);
    const brokenDir = join(root, "data", ".broken");
    const markers = existsSync(brokenDir) ? readdirSync(brokenDir) : [];
    assert("debug: the broken route leaves a marker", markers.some((m) => m.includes("guard") && m.endsWith(".broken")), markers.join(","));
    assert("debug: the broken model leaves a marker", markers.some((m) => m.includes("Broken.ts")), markers.join(","));
  }

  {
    const root = project({ "src/routes/ping/get.ts": PING, "src/routes/guard/get.ts": GUARD });
    const b = await boot(root, { TINA4_DEBUG: "false", TINA4_STRICT_DISCOVER: "false" });
    const ready = await waitReady(b);
    assert("production opt-out: TINA4_STRICT_DISCOVER=false serves without the file",
      ready && (await status(b.port, "/ping")) === 200, b.out());
  }

  {
    const root = project({ "src/routes/ping/get.ts": PING, "src/routes/guard/get.ts": GUARD });
    const b = await boot(root, { TINA4_DEBUG: "true", TINA4_STRICT_DISCOVER: "true" });
    const [code, served] = await runToExit(b);
    assert("debug opt-in: TINA4_STRICT_DISCOVER=true makes the dev boot strict", !served && code === 1, `code=${code}\n${b.out()}`);
  }

  {
    const root = project({ "src/routes/ping/get.ts": PING });
    const b = await boot(root, { TINA4_DEBUG: "false" });
    const ready = await waitReady(b);
    assert("production: a healthy project serves", ready && (await status(b.port, "/ping")) === 200, b.out());
  }

  {
    // A production cluster: workers that refuse must not be re-forked forever.
    const root = project({ "src/routes/ping/get.ts": PING, "src/routes/guard/get.ts": GUARD });
    const b = await boot(root, { TINA4_DEBUG: "false", TINA4_PRODUCTION: "true" });
    const [code, served] = await runToExit(b, 60000, false);
    assert("cluster: the primary stops and exits 1 instead of re-forking", !served && code === 1, `code=${code}\n${b.out().slice(-2000)}`);
    const reforks = (b.out().match(/restarting\.\.\./g) ?? []).length;
    assert("cluster: no worker is re-forked after a discovery refusal", reforks === 0, `reforks=${reforks}`);
  }

  {
    const root = project({ "src/routes/typo/get.ts": `throw new Error("typo");\nexport default async () => null;\n` });
    const previous = process.cwd();
    process.chdir(root);
    try {
      let lenientThrew = false;
      try { await discoverRoutes(join(root, "src/routes")); } catch { lenientThrew = true; }
      assert("a re-discovery pass never throws", !lenientThrew);

      // A fresh file: the module loader caches a failed import's URL.
      const strictRoot = project({ "src/routes/typo/get.ts": `throw new Error("typo");\nexport default async () => null;\n` });
      let caught: unknown = null;
      try { await discoverRoutes(join(strictRoot, "src/routes"), { strict: true }); } catch (err) { caught = err; }
      assert("a strict pass throws DiscoveryError", caught instanceof DiscoveryError, String(caught));
      if (caught instanceof DiscoveryError) {
        assert("DiscoveryError names the file", caught.message.includes("typo"));
        assert("DiscoveryError keeps the original error as cause",
          caught.cause instanceof Error && (caught.cause as Error).message === "typo");
      }
    } finally {
      process.chdir(previous);
    }
  }
} finally {
  for (const child of children) {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  await new Promise((r) => setTimeout(r, 300));
  for (const root of roots) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* a child may still hold a file on Windows */ }
  }
}

console.log(`\n  ${pass} passed, ${fail} failed\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
