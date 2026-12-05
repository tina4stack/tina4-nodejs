/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * ADR-0111 (tina4-python#338): a middleware hook runs where a route handler
 * runs, so a hook that waits on I/O stalls no more than a handler that does.
 *
 * Python ran class middleware hooks synchronously on its event loop and never
 * awaited an async one, so a hook doing a lookup stalled every in-flight
 * request. Node awaits before/after hooks: an async hook awaiting I/O yields
 * the event loop, so a concurrent request is served meanwhile, and the hook's
 * result still decides the response. This pins both halves.
 *
 * NO MOCKS: a real startServer() on a real socket, two real concurrent requests.
 *
 * Run with: npx tsx test/middlewareAwaitedHook.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../packages/core/src/server.ts";
import { MiddlewareRunner } from "../packages/core/src/middleware.ts";
import { freePort } from "./freePort.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Stands in for a middleware awaiting a database or JWKS lookup. */
class AwaitingLookup {
  static async beforeLookup(req: any, res: any): Promise<unknown> {
    const path = String(req.path ?? req.url ?? "");
    if (path.startsWith("/slow-before")) await wait(1500);
    if (path.startsWith("/deny")) { await wait(50); return false; }
    return null;
  }

  static afterDone = 0;

  static async afterAudit(req: any, res: any): Promise<unknown> {
    const path = String(req.path ?? req.url ?? "");
    if (path.startsWith("/slow-after")) {
      await wait(1500);
      AwaitingLookup.afterDone++;
    }
    return null;
  }
}

// One fixed handler source for every route: it answers with its own path.
const ROUTE_SOURCE = "export default async function (q: any, r: any) { return r.json({ route: String(q.path ?? q.url) }); }\n";
const root = mkdtempSync(join(tmpdir(), "tina4-mw-338-"));
const routesDir = join(root, "src", "routes");
for (const name of ["fast", "slow-before", "slow-after", "deny"]) {
  mkdirSync(join(routesDir, name), { recursive: true });
  writeFileSync(join(routesDir, name, "get.ts"), ROUTE_SOURCE);
}

const PORT = await freePort();
let server: any;

async function timed(path: string): Promise<[number, number, string]> {
  const started = performance.now();
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`);
  const body = await res.text();
  return [res.status, (performance.now() - started) / 1000, body];
}

async function fastWhile(slowPath: string): Promise<[number, number]> {
  const slow = timed(slowPath);
  await wait(300);
  const [status, fastSeconds] = await timed("/fast");
  const [slowStatus, slowSeconds] = await slow;
  assert(`GET /fast answers while ${slowPath} is inside its hook`, status === 200 && slowStatus === 200);
  return [fastSeconds, slowSeconds];
}

console.log("=== Awaited middleware hooks do not stall other requests (ADR-0111) ===\n");

try {
  MiddlewareRunner.use(AwaitingLookup);
  server = await startServer({ port: PORT, host: "127.0.0.1", routesDir } as never);
  await timed("/fast"); // warm up

  {
    const [fast, slow] = await fastWhile("/slow-before");
    assert("the async before hook is awaited (the slow request waits for it)", slow >= 1.4, `slow=${slow.toFixed(3)}s`);
    assert("a concurrent request is not delayed behind an awaiting before hook", fast < 0.6, `fast=${fast.toFixed(3)}s`);
  }

  {
    // Node sends the response before the after pass (server.ts: after-hook
    // header changes are no-ops once flushed), so an after hook never delays
    // its own response either; it still runs to completion.
    const slow = timed("/slow-after");
    await wait(300);
    const [status, fast] = await timed("/fast");
    await slow;
    await wait(1600);
    assert("a concurrent request is not delayed behind an awaiting after hook", status === 200 && fast < 0.6, `fast=${fast.toFixed(3)}s`);
    assert("the async after hook runs to completion", AwaitingLookup.afterDone === 1, `afterDone=${AwaitingLookup.afterDone}`);
  }

  {
    const [status, , body] = await timed("/deny");
    assert("an async before hook's resolved false still denies (403)", status === 403 && !body.includes("\"route\""),
      `status=${status} body=${body.slice(0, 80)}`);
  }
} catch (err) {
  assert("no unexpected error", false, err instanceof Error ? `${err.name}: ${err.message}` : typeof err);
} finally {
  try { server?.close(); } catch { /* best effort */ }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`\n  ${pass} passed, ${fail} failed\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
