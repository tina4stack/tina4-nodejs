/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * After-hooks on a request the auth gate refuses.
 *
 * The after pass covers exactly the middleware whose before pass was reached.
 * On a refused request that is the application-wide middleware (it runs before
 * the gate) and never the route's own middleware (it runs after the gate).
 * Before, a refused request ran no after-hook at all, so an application-wide
 * acquire/release pair leaked one slot per refused request.
 *
 * Real dispatch through the TestClient front controller; the trace is the
 * hooks' own side effect. Case names match tina4-python, tina4-php and
 * tina4-ruby.
 * Run with: npx tsx test/afterHooksOnARefusedRequest.test.ts
 */
import { TestClient, defaultRouter, MiddlewareRunner, getToken } from "../packages/core/src/index.ts";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
}

const trace: string[] = [];

class AhrAppWidePair {
  static beforeAppWide(req: any, res: any): [any, any] { trace.push("app before"); return [req, res]; }
  static afterAppWide(req: any, res: any): [any, any] { trace.push("app after"); return [req, res]; }
}
class AhrRoutePair {
  static beforeRoutePair(req: any, res: any): [any, any] { trace.push("route before"); return [req, res]; }
  static afterRoutePair(req: any, res: any): [any, any] { trace.push("route after"); return [req, res]; }
}

defaultRouter.get("/ahr/guarded", async (_req: any, res: any) => {
  trace.push("handler");
  return res.json({ ok: true });
}).secure().middleware(AhrRoutePair);
MiddlewareRunner.use(AhrAppWidePair);

const client = new TestClient();

console.log("=== After hooks on a refused request (Node) ===");
try {
  {
    trace.length = 0;
    const r = await client.get("/ahr/guarded");
    check("a refused request runs the app wide after hooks", r.status === 401 && trace.includes("app after"),
      `status=${r.status} trace=${JSON.stringify(trace)}`);
  }
  {
    trace.length = 0;
    const r = await client.get("/ahr/guarded");
    check("a refused request does not run the routes own after hooks",
      r.status === 401 && JSON.stringify(trace) === JSON.stringify(["app before", "app after"]),
      `status=${r.status} trace=${JSON.stringify(trace)}`);
  }
  {
    trace.length = 0;
    const token = getToken({ sub: "ahr-user" }, 600);
    const r = await client.get("/ahr/guarded", { headers: { Authorization: `Bearer ${token}` } });
    check("an allowed request runs every hook pair",
      r.status === 200 && JSON.stringify(trace) === JSON.stringify(["app before", "route before", "handler", "app after", "route after"]),
      `status=${r.status} trace=${JSON.stringify(trace)}`);
  }
} finally {
  MiddlewareRunner.reset();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
