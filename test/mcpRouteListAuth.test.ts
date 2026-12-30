/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The dev MCP `route_list` tool must report `auth_required` as the auth gate
 * actually enforces it. A `.noAuth()` write route answers an anonymous request,
 * yet route_list used to report it `auth_required: true` (it read `secure` only),
 * telling an AI agent a public route was protected.
 *
 * Property: for every row route_list returns, `auth_required` equals whether an
 * anonymous request through TestClient (the same gate as the live server) is
 * refused with 401/403. Real MCP dispatch, real router, no mocks.
 * Run with: npx tsx test/mcpRouteListAuth.test.ts
 */
import { McpServer, registerDevTools } from "../packages/core/src/mcp.js";
import { Router } from "../packages/core/src/router.js";
import { TestClient } from "../packages/core/src/testClient.js";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`  PASS ${name}`); pass++; }
  else { console.log(`  FAIL ${name} ${detail}`); fail++; }
}

process.env.TINA4_NO_BROWSER = "true";
process.env.TINA4_CSRF = "false";

const h = async (_req: any, res: any) => res.json({ ok: true });
const router = new Router();
router.get("/get", h);
router.get("/get-secure", h).secure();
router.get("/get-role", h).role("admin");
router.get("/get-can-noauth", h).can("x.read").noAuth();
router.post("/post", h);
router.post("/post-noauth", h).noAuth();
router.put("/put-noauth", h).noAuth();
router.patch("/patch-noauth", h).noAuth();
router.delete("/delete-noauth", h).noAuth();
router.post("/post-secure-noauth", h).secure().noAuth();
router.post("/post-noauth-secure", h).noAuth().secure();
router.post("/post-role", h).role("admin");
router.post("/post-role-noauth", h).role("admin").noAuth();
router.addRoute({ method: "POST", pattern: "/post-secure-false", handler: h, secure: false });
router.addRoute({ method: "POST", pattern: "/post-def-noauth", handler: h, noAuth: true });
// Plain-JS callers can pass non-booleans; the gate compares with === true.
router.addRoute({ method: "POST", pattern: "/post-noauth-truthy", handler: h, noAuth: 1 as any });
router.addRoute({ method: "GET", pattern: "/get-secure-truthy", handler: h, secure: 1 as any });
router.any("/any", h);
router.any("/any-secure", h).secure();
router.any("/any-noauth", h).noAuth();
router.group("/grp", (g) => {
  g.post("/post-noauth", h).noAuth();
  g.group("/n", (n) => { n.put("/put-noauth", h).noAuth(); });
});

async function main(): Promise<void> {
  const server = new McpServer("/route-list-auth-mcp", "RouteListAuth");
  registerDevTools(server);
  (globalThis as any).__tina4_router = router;
  const raw = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "route_list", arguments: {} } });
  const rows: any[] = JSON.parse(JSON.parse(raw).result.content[0].text);
  assert("route_list returns every registered route", rows.length === router.listRoutes().length && rows.length > 30, String(rows.length));

  const client = new TestClient(router);
  let publicWrites = 0;
  for (const row of rows) {
    const method = String(row.method).toLowerCase();
    const send = (client as any)[method === "delete" ? "delete" : method]?.bind(client);
    if (!send) continue; // HEAD / OPTIONS from any(): no TestClient verb
    const res = await send(row.path, method === "get" ? undefined : { json: {} });
    const refused = res.status === 401 || res.status === 403;
    if (!refused && method !== "get") publicWrites++;
    assert(`${row.method} ${row.path}: auth_required=${row.auth_required} matches anonymous ${res.status}`,
      row.auth_required === refused);
  }
  // Guard against a vacuous pass: the noAuth write routes above must have been reached.
  // /post-noauth-secure is not one of them: the last of .noAuth() and .secure() wins.
  assert("noAuth write routes were exercised", publicWrites >= 13, String(publicWrites));
  assert("/post-noauth-secure is secured (the last of noAuth/secure wins)",
    rows.some((row) => row.path === "/post-noauth-secure" && row.auth_required === true));

  console.log(`\n${pass} passed, ${fail} failed`);
  delete (globalThis as any).__tina4_router;
  exitOnceDrained(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); exitOnceDrained(1); });
