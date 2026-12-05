/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A status set with status() is kept by the body helpers that follow it.
 *
 * res.status(404) then res.render(...) answered 200: render reset the status
 * to its default. With no status argument it now keeps the status already set,
 * like json() and the callable already did (ADR-0019 decision 3); an explicit
 * argument still wins.
 *
 * Real dispatch through the TestClient front controller. Case names match
 * tina4-python, tina4-php and tina4-ruby.
 * Run with: npx tsx test/responseStatusKept.test.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestClient, defaultRouter } from "../packages/core/src/index.ts";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
}

const templates = mkdtempSync(join(tmpdir(), "tina4-rsk-"));
writeFileSync(join(templates, "page.twig"), "<p>{{ x }}</p>");

defaultRouter.get("/rsk/call", async (_q: any, s: any) => { s.status(404); return s({ missing: true }); }).noAuth();
defaultRouter.get("/rsk/call-explicit", async (_q: any, s: any) => { s.status(404); return s({ created: true }, 201); }).noAuth();
defaultRouter.get("/rsk/call-default", async (_q: any, s: any) => s({ ok: true })).noAuth();
defaultRouter.get("/rsk/json", async (_q: any, s: any) => { s.status(404); return s.json({ missing: true }); }).noAuth();
defaultRouter.get("/rsk/render", async (_q: any, s: any) => { s.status(404); return s.render("page.twig", { x: 1 }, undefined, templates); }).noAuth();
defaultRouter.get("/rsk/render-default", async (_q: any, s: any) => s.render("page.twig", { x: 1 }, undefined, templates)).noAuth();

const client = new TestClient();

console.log("=== Response status kept (Node) ===");
try {
  {
    const r = await client.get("/rsk/call");
    check("a status set before calling the response is kept", r.status === 404 && JSON.stringify(r.json()) === JSON.stringify({ missing: true }), `status=${r.status}`);
  }
  {
    const r = await client.get("/rsk/call-explicit");
    check("an explicit status on the call still wins", r.status === 201, `status=${r.status}`);
  }
  {
    const r = await client.get("/rsk/call-default");
    check("calling a fresh response still answers 200", r.status === 200, `status=${r.status}`);
  }
  {
    const r = await client.get("/rsk/json");
    check("a status set before json is kept", r.status === 404, `status=${r.status}`);
  }
  {
    const r = await client.get("/rsk/render");
    check("a status set before render is kept", r.status === 404 && r.body.includes("<p>1</p>"), `status=${r.status} body=${r.body.slice(0, 80)}`);
  }
  {
    const r = await client.get("/rsk/render-default");
    check("rendering a fresh response still answers 200", r.status === 200, `status=${r.status}`);
  }
} finally {
  rmSync(templates, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
