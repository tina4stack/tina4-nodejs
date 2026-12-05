/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * AutoCrud secureReads: an opt-in token requirement on the read routes.
 *
 * ADR-0094, as amended on 2026-12-05: AutoCrud.register(..., { secureReads: true })
 * and AutoCrud.discover(..., { secureReads: true }) make the list and get-by-id
 * routes require a token, exactly as a `secure: true` route does, and the route
 * list and Swagger report them as secured. The default stays false: reads are
 * public, with no change in behaviour.
 *
 * NO MOCKS: a real on-disk SQLite database, the real router, real tokens, real
 * dispatch through the front controller by TestClient and the real Swagger
 * generator. Case names match tina4-python, tina4-php and tina4-ruby.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoCrud, initDatabase, getAdapter, adapterExecute, closeDatabase } from "../packages/orm/src/index.ts";
import type { DiscoveredModel } from "../packages/orm/src/index.ts";
import { TestClient, defaultRouter, getToken } from "../packages/core/src/index.ts";
import { generate } from "../packages/swagger/src/generator.ts";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); } else { failed++; console.log(`  FAIL ${name} ${detail}`); }
}

function modelFor(tableName: string): DiscoveredModel {
  return {
    filePath: `src/models/${tableName}.ts`,
    definition: {
      tableName,
      fields: {
        id: { type: "integer", primaryKey: true, autoIncrement: true },
        name: { type: "string" },
      },
    },
  };
}

/** A fresh router holding only the routes AutoCrud generated. */
function mount(): void {
  defaultRouter.clear();
  for (const route of AutoCrud.generateRoutes()) defaultRouter.addRoute(route);
  AutoCrud.clear();
}

const routeFor = (method: string, pattern: string) =>
  defaultRouter.getRoutes().filter((r) => r.method === method && r.pattern === pattern);
const swaggerGet = (pattern: string) => {
  const spec = generate(defaultRouter.getRoutes(), []) as any;
  return spec.paths[pattern]?.get;
};
const token = () => ({ headers: { Authorization: `Bearer ${getToken({ sub: "reader" }, 600)}` } });
const names = (body: string) => (JSON.parse(body).records as Array<{ name: string }>).map((r) => r.name);

const tmp = mkdtempSync(join(tmpdir(), "tina4-secure-reads-"));
console.log("=== AutoCrud secureReads (Node) ===");
try {
  await initDatabase({ url: `sqlite:///${join(tmp, "secure_reads.db")}` });
  const adapter = getAdapter();
  for (const table of ["secure_read_item", "discovered_read_item"]) {
    await adapterExecute(adapter, `CREATE TABLE ${table} (id INTEGER PRIMARY KEY AUTOINCREMENT, name VARCHAR(50))`);
    await adapterExecute(adapter, `INSERT INTO ${table} (name) VALUES ('first row')`);
  }
  const client = new TestClient();

  AutoCrud.register(modelFor("secure_read_item"), "/api", { secureReads: true });
  mount();
  {
    const r = await client.get("/api/secure_read_item");
    check("autocrud_secure_reads_refuses_an_anonymous_list", r.status === 401 && !r.body.includes("first row"), `status=${r.status}`);
  }
  {
    const r = await client.get("/api/secure_read_item/1");
    check("autocrud_secure_reads_refuses_an_anonymous_get_by_id", r.status === 401 && !r.body.includes("first row"), `status=${r.status}`);
  }
  {
    const listed = await client.get("/api/secure_read_item", token());
    const one = await client.get("/api/secure_read_item/1", token());
    check("autocrud_secure_reads_serves_an_authorised_read",
      listed.status === 200 && JSON.stringify(names(listed.body)) === '["first row"]'
        && one.status === 200 && (one.json() as any)?.data?.name === "first row",
      `list=${listed.status} ${listed.body.slice(0, 80)} one=${one.status} ${one.body.slice(0, 80)}`);
  }
  {
    const patterns = ["/api/secure_read_item", "/api/secure_read_item/{id}"];
    const listed = patterns.map((p) => routeFor("GET", p));
    const ops = patterns.map(swaggerGet);
    check("autocrud_secure_reads_is_reported_in_route_lists_and_swagger",
      listed.every((m) => m.length === 1 && m[0].secure === true)
        && ops.every((op) => Array.isArray(op?.security) && op.security.length > 0 && op.responses?.["401"] !== undefined),
      `routes=${JSON.stringify(listed.map((m) => m.map((r) => r.secure)))} ops=${JSON.stringify(ops.map((op) => op?.security))}`);
  }

  AutoCrud.register(modelFor("secure_read_item"));
  mount();
  {
    const listed = await client.get("/api/secure_read_item");
    const one = await client.get("/api/secure_read_item/1");
    const write = await client.post("/api/secure_read_item", { json: { name: "x" } });
    const op = swaggerGet("/api/secure_read_item");
    check("autocrud_reads_stay_public_by_default",
      listed.status === 200 && JSON.stringify(names(listed.body)) === '["first row"]'
        && one.status === 200 && (one.json() as any)?.data?.name === "first row"
        && routeFor("GET", "/api/secure_read_item")[0]?.secure !== true
        && !(Array.isArray(op?.security) && op.security.length > 0)
        && write.status === 401,
      `list=${listed.status} one=${one.status} write=${write.status} security=${JSON.stringify(op?.security)}`);
  }

  {
    const found = AutoCrud.discover([modelFor("discovered_read_item")], "/api", { secureReads: true });
    mount();
    const anonymousList = await client.get("/api/discovered_read_item");
    const anonymousOne = await client.get("/api/discovered_read_item/1");
    const listed = await client.get("/api/discovered_read_item", token());
    check("autocrud_discover_honours_secure_reads",
      JSON.stringify(found) === '["discovered_read_item"]' && anonymousList.status === 401 && anonymousOne.status === 401
        && listed.status === 200 && JSON.stringify(names(listed.body)) === '["first row"]',
      `found=${JSON.stringify(found)} anon=${anonymousList.status}/${anonymousOne.status} list=${listed.status}`);
  }
} finally {
  defaultRouter.clear();
  AutoCrud.clear();
  await closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
