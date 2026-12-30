/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A route a discovered file registers as it loads is served.
 *
 * Python discovers a route file by importing it, and the `@get` on its handler
 * registers the route there and then. Node discovers `src/routes/hello/get.ts`
 * by importing it too, but `startServer()` copied the default router BEFORE
 * discovery ran, so a `Router.get()` (or `get()`, or `Router.post().noAuth()`)
 * inside the file landed in a table nobody served from: the route answered 404
 * while the file's own default export answered 200. Discovery now returns what
 * each file registered while it loaded, so startServer, the dev reload and
 * `tina4nodejs routes` all see it.
 *
 * NO MOCKS: real project trees on disk, a REAL startServer() in a child
 * process, real HTTP.
 *
 * Run with: npx tsx test/routerInDiscoveredFile.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { freePort } from "./freePort.ts";
import { discoverRoutes, _resetRouteDiscovery } from "../packages/core/src/routeDiscovery.ts";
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
const CORE_URL = pathToFileURL(join(REPO, "packages/core/src/index.ts")).href;
const TSX_LOADER = pathToFileURL(join(REPO, "node_modules/tsx/dist/loader.mjs")).href;
const SECRET = "tina4-nodejs-test-suite-secret-0123456789abcdef";
const roots: string[] = [];
const children: ChildProcess[] = [];

const IMPORT = `import { Router, get } from ${JSON.stringify(CORE_URL)};\n`;

/** The book's shape: a Router call beside the file's own default handler. */
const HELLO = `${IMPORT}
Router.get("/hello/inside", async (_req: any, res: any) => res.json({ from: "Router.get in hello/get.ts" }));
export default async function (_req: any, res: any) { return res.json({ from: "default export" }); }
`;
/** A discovered file whose only routes are registered, with no default export. */
const ONLY_REGISTERS = `${IMPORT}
get("/registered/top-level", async (_req: any, res: any) => res.json({ from: "get()" }));
Router.post("/registered/write", async (_req: any, res: any) => res.json({ from: "Router.post" }, 201)).noAuth();
`;

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "tina4-router-in-file-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  for (const [rel, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), source);
  }
  writeFileSync(join(root, "server.ts"), `
import { startServer } from ${JSON.stringify(CORE_URL)};
process.chdir(${JSON.stringify(root)});
await startServer({ port: Number(process.env.PORT), host: "127.0.0.1", basePath: ${JSON.stringify(root)} });
console.log("TEST-SERVER-READY");
`);
  return root;
}

interface Boot { child: ChildProcess; port: number; out: () => string }

async function boot(root: string): Promise<Boot> {
  const port = await freePort();
  const env: Record<string, string | undefined> = {
    ...process.env, PORT: String(port), TINA4_NO_BROWSER: "true", TINA4_NO_AI_PORT: "true",
    TINA4_OVERRIDE_CLIENT: "true", TINA4_SECRET: SECRET, TINA4_DEBUG: "false",
  };
  delete env.TINA4_PRODUCTION;
  delete env.TINA4_DATABASE_URL;
  delete env.TINA4_STRICT_DISCOVER;
  const child = spawn(process.execPath, ["--import", TSX_LOADER, join(root, "server.ts")], {
    cwd: REPO, env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  child.stdout!.on("data", (c) => { out += c; });
  child.stderr!.on("data", (c) => { out += c; });
  return { child, port, out: () => out };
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

async function request(port: number, method: string, path: string): Promise<[number, string]> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method });
  return [res.status, await res.text()];
}

try {
  console.log("\n  A route a discovered file registers as it loads is served\n");

  {
    const root = project({ "src/routes/hello/get.ts": HELLO, "src/routes/only/get.ts": ONLY_REGISTERS });
    const b = await boot(root);
    const ready = await waitReady(b);
    assert("the server starts", ready, b.out());
    if (ready) {
      const [inside, insideBody] = await request(b.port, "GET", "/hello/inside");
      assert("Router.get() inside a discovered get.ts answers 200", inside === 200, `status=${inside} ${insideBody}`);
      assert("... with its own handler's body", insideBody.includes("Router.get in hello/get.ts"), insideBody);

      const [own, ownBody] = await request(b.port, "GET", "/hello");
      assert("the file's default export still answers", own === 200 && ownBody.includes("default export"), `${own} ${ownBody}`);

      const [top, topBody] = await request(b.port, "GET", "/registered/top-level");
      assert("top-level get() in a discovered file with no default export answers 200",
        top === 200 && topBody.includes("get()"), `${top} ${topBody}`);

      const [write, writeBody] = await request(b.port, "POST", "/registered/write");
      assert("Router.post().noAuth() keeps its modifier: 201 with no token",
        write === 201 && writeBody.includes("Router.post"), `${write} ${writeBody}`);

      assert("a file that only registers routes is not reported as missing a handler",
        !/only.get\.ts does not export a handler/.test(b.out()), b.out());
      assert("the boot log lists the registered route", b.out().includes("/hello/inside"), b.out());
    }
  }

  {
    // The scan itself, as `tina4nodejs routes` and the dev reload use it.
    _resetRouteDiscovery();
    const root = project({ "src/routes/hello/get.ts": HELLO });
    const routesDir = join(root, "src/routes");
    const first = await discoverRoutes(routesDir);
    const inside = first.find((r) => r.pattern === "/hello/inside");
    assert("discoverRoutes returns the route the file registered", inside?.method === "GET", JSON.stringify(first.map((r) => r.pattern)));
    assert("... tagged with the file that registered it", (inside?.filePath ?? "").endsWith(join("hello", "get.ts")), String(inside?.filePath));
    const insideAt = first.findIndex((r) => r.pattern === "/hello/inside");
    const ownAt = first.findIndex((r) => r.pattern === "/hello");
    assert("... ahead of the file's own route", insideAt >= 0 && ownAt > insideAt, `inside=${insideAt} own=${ownAt}`);

    const again = await discoverRoutes(routesDir);
    assert("an unchanged file is not re-reported on the next scan", again.length === 0, JSON.stringify(again.map((r) => r.pattern)));

    // An edit (the dev reload path): the re-imported file's new registration comes back.
    const file = join(routesDir, "hello", "get.ts");
    writeFileSync(file, HELLO.replace("/hello/inside", "/hello/edited"));
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);
    const edited = await discoverRoutes(routesDir);
    assert("an edited file's new registration is returned on re-scan",
      edited.some((r) => r.pattern === "/hello/edited"), JSON.stringify(edited.map((r) => r.pattern)));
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

console.log(`\n  Router-in-discovered-file: ${pass} passed, ${fail} failed\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
