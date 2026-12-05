/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The path a middleware reads is the path the router matches.
 *
 * `req.path` is the path as sent with every percent-escape decoded once,
 * except %2F and %25 - the same single decode the router applies
 * (matchablePath). A middleware that guards an area by path therefore reads
 * /admin/report for /%61dmin/report, exactly as the router does. `req.rawPath`
 * keeps the path as sent.
 *
 * Real dispatch through the TestClient front controller; no test doubles.
 * Case names match tina4-python, tina4-php and tina4-ruby.
 * Run with: npx tsx test/requestPathRoutingForm.test.ts
 */
import { TestClient, defaultRouter, MiddlewareRunner } from "../packages/core/src/index.ts";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
}

const seen: string[] = [];
const seenUrls: string[] = [];
const served: string[] = [];

class RpfAreaGuard {
  static beforeAreaGuard(req: any, res: any): unknown {
    seen.push(req.path);
    seenUrls.push(req.url);
    if (req.path.startsWith("/rpf-admin")) return res.json({ error: "blocked" }, 403);
    return [req, res];
  }
}

defaultRouter.get("/rpf-admin/report", async (req: any, res: any) => {
  served.push(req.path);
  return res.json({ report: "admin" });
}).noAuth();
defaultRouter.get("/rpf-open/{name}", async (req: any, res: any) => {
  served.push(req.path);
  return res.json({ name: req.params.name, path: req.path, raw: req.rawPath });
}).noAuth();
defaultRouter.get("/rpf-landing", async (req: any, res: any) => {
  served.push(req.path);
  return res.json({ landing: true });
}).noAuth();
MiddlewareRunner.use(RpfAreaGuard);

const client = new TestClient();
const reset = (): void => { seen.length = 0; seenUrls.length = 0; served.length = 0; };

console.log("=== Request path routing form (Node) ===");
try {
  {
    reset();
    const r = await client.get("/%72pf-admin/report");
    check("a path guard sees an escaped letter decoded",
      r.status === 403 && JSON.stringify(seen) === JSON.stringify(["/rpf-admin/report"]) && served.length === 0,
      `status=${r.status} seen=${JSON.stringify(seen)} served=${JSON.stringify(served)}`);
  }
  {
    reset();
    const r = await client.get("/rpf-admin/report");
    check("a path guard still refuses the plain path", r.status === 403 && served.length === 0, `status=${r.status}`);
  }
  {
    // "%%37%32" decodes once to the text "%72", never on to "r": no route is
    // /%72pf-admin/report, so nothing is served.
    reset();
    const r = await client.get("/%%37%32pf-admin/report");
    check("a percent escape is decoded only once", r.status === 404 && served.length === 0,
      `status=${r.status} served=${JSON.stringify(served)}`);
  }
  {
    reset();
    const r = await client.get("//rpf-admin/report");
    check("a doubled leading slash does not reach a route", r.status !== 200 && served.length === 0,
      `status=${r.status} served=${JSON.stringify(served)}`);
  }
  {
    // "//rpf-host/rpf-landing" is a path, not a host followed by a path: it
    // reaches no route, never /rpf-landing on a host called "rpf-host".
    reset();
    const r = await client.get("//rpf-host/rpf-landing");
    check("a doubled leading slash is not read as a host",
      r.status === 404 && served.length === 0,
      `status=${r.status} served=${JSON.stringify(served)} urls=${JSON.stringify(seenUrls)}`);
  }
  {
    reset();
    const r = await client.get("/rpf-open/a%2Fb");
    check("an encoded slash stays encoded in the request path",
      r.status === 200 && JSON.stringify(r.json()) === JSON.stringify({ name: "a/b", path: "/rpf-open/a%2Fb", raw: "/rpf-open/a%2Fb" }),
      `status=${r.status} body=${r.body}`);
  }
  {
    reset();
    const r = await client.get("/rpf-open/caf%C3%A9");
    check("the request keeps the path as sent",
      r.status === 200 && JSON.stringify(r.json()) === JSON.stringify({ name: "café", path: "/rpf-open/café", raw: "/rpf-open/caf%C3%A9" }),
      `status=${r.status} body=${r.body}`);
  }
  {
    // Python, PHP and Ruby drop ONE trailing slash before matching; none of the
    // four lets two or more reach a route.
    reset();
    const statuses = [];
    for (const path of ["/rpf-open/x//", "/rpf-open/x///"]) statuses.push((await client.get(path)).status);
    check("more than one trailing slash reaches no route",
      statuses.every((status) => status === 404) && served.length === 0,
      `statuses=${JSON.stringify(statuses)} served=${JSON.stringify(served)}`);
  }
  {
    reset();
    const r = await client.get("/rpf-open/x/");
    check("one trailing slash reaches the route", r.status === 200, `status=${r.status}`);
  }
  {
    reset();
    const r = await client.get("/rpf-x/../rpf-open/y");
    check("a dot segment is not resolved before matching", r.status === 404 && served.length === 0,
      `status=${r.status} served=${JSON.stringify(served)}`);
  }
  {
    reset();
    const statuses = [];
    for (const path of ["/rpf-open/..", "/rpf-open/%2e%2e", "/rpf-open/%2E%2E", "/rpf-open/a%2F.."]) {
      statuses.push((await client.get(path)).status);
    }
    check("a parameter never carries a parent segment",
      statuses.every((status) => status === 404) && served.length === 0,
      `statuses=${JSON.stringify(statuses)} served=${JSON.stringify(served)}`);
  }
} finally {
  MiddlewareRunner.reset();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
