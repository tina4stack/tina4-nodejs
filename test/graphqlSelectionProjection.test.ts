/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A selection set returns the selected fields, whatever the resolver hands back.
 *
 * Same cases as tina4-ruby's spec/graphql_selection_projection_spec.rb, so the
 * four frameworks are held to one behaviour:
 *
 *  - a resolver returning `db.fetch(...)` (a DatabaseResult) came back as ONE
 *    empty object, though the field's type is a list: a DatabaseResult is
 *    iterable but not an Array. It is now its rows;
 *  - ORM records, `Model.all()` / `Model.where()` and a stored `false` keep
 *    working (they already did here; Ruby broke them);
 *  - two GraphQL validation rules (spec 5.3.1 and 5.3.3) keep a response to the
 *    fields the schema declares. An ORM record holds every column the row has,
 *    so `{ viaFind { hidden_hash } }` sent a column the type does not declare;
 *    that field is now refused. An object-typed field with no selection set sent
 *    the whole value, every column included; it is now refused too.
 *
 * Real SQLite file, real ORM, the real GraphQL engine, and a real route through
 * the real front controller (TestClient) for the HTTP cases. No doubles.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphQL } from "../packages/core/src/graphql.ts";
import { TestClient, defaultRouter } from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import { BaseModel, initDatabase, getAdapter, closeDatabase } from "../packages/orm/src/index.ts";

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

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A failure's detail. A leaked ORM model can hold a cycle, and the report must not throw. */
function show(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch (e) {
    return `<unserialisable: ${e instanceof Error ? e.message : String(e)}>`;
  }
}

class GqlSelItem extends BaseModel {
  static tableName = "gql_sel_item";
  static fields = {
    id: { type: "integer" as const, primaryKey: true },
    name: { type: "string" as const },
    secret_note: { type: "string" as const },
    active: { type: "boolean" as const },
  };
}

const ENDPOINT = "/gql-selection-projection";
const tmp = mkdtempSync(join(tmpdir(), "tina4-gql-selection-"));
const db = await initDatabase({ url: `sqlite:///${join(tmp, "sel.db")}` });
await db.execute(
  "CREATE TABLE gql_sel_item (id INTEGER PRIMARY KEY, name VARCHAR(20), secret_note VARCHAR(20), " +
    "active BOOLEAN, hidden_hash VARCHAR(40))",
);
for (const row of [[1, "alpha", "s0", 1, "h-alpha"], [2, "bravo", "s1", 0, "h-bravo"]]) {
  await db.execute("INSERT INTO gql_sel_item (id, name, secret_note, active, hidden_hash) VALUES (?, ?, ?, ?, ?)", row);
}

const gql = new GraphQL().fromOrm(GqlSelItem as any, getAdapter() as any);
gql.addQuery("viaFetch", {}, "[GqlSelItem]", async () => db.fetch("SELECT * FROM gql_sel_item ORDER BY id"));
gql.addQuery("viaAll", {}, "[GqlSelItem]", async () => GqlSelItem.all());
gql.addQuery("viaWhere", {}, "[GqlSelItem]", async () => GqlSelItem.where("id > ?", [1]));
gql.addQuery("viaRecords", {}, "[GqlSelItem]", async () => [await GqlSelItem.findById(1), await GqlSelItem.findById(2)]);
gql.addQuery("viaFind", {}, "GqlSelItem", async () => GqlSelItem.findById(1));
// Rows holding a real false, the way a resolver maps DB rows.
gql.addQuery("viaRows", {}, "[GqlSelItem]", async () =>
  (await db.fetch("SELECT * FROM gql_sel_item ORDER BY id")).toArray().map((row) => ({ ...row, active: row.active === 1 })),
);
gql.addQuery("viaRow", {}, "GqlSelItem", () => ({ name: "bravo", active: false }));
gql.addQuery("itemCount", {}, "Int", () => 2);

async function data(query: string, field: string): Promise<unknown> {
  const result = await gql.execute(query);
  if (result.errors) return { errors: result.errors };
  return (result.data as Record<string, unknown>)[field];
}

async function refused(label: string, query: string, message: string): Promise<void> {
  const result = await gql.execute(query);
  assert(label, result.data === null && same((result.errors ?? []).map((e) => e.message), [message]), show(result));
}

try {
  console.log("\n--- graphql selection projection ---");

  assert("from_orm list keeps to the selected fields",
    same(await data("{ gqlSelItems { name } }", "gqlSelItems"), [{ name: "alpha" }, { name: "bravo" }]));
  assert("from_orm single keeps to the selected fields",
    same(await data('{ gqlSelItem(id: "1") { name } }', "gqlSelItem"), { name: "alpha" }));

  const fetched = await data("{ viaFetch { name } }", "viaFetch");
  assert("a DatabaseResult is projected to the selected fields, as a list",
    same(fetched, [{ name: "alpha" }, { name: "bravo" }]), show(fetched));

  assert("an ORM record is projected to the selected fields", same(await data("{ viaFind { name } }", "viaFind"), { name: "alpha" }));
  assert("an ORM record answers a snake_case field", same(await data("{ viaFind { secret_note } }", "viaFind"), { secret_note: "s0" }));

  assert("each record of Model.all() resolves its fields",
    same(await data("{ viaAll { id name } }", "viaAll"), [{ id: 1, name: "alpha" }, { id: 2, name: "bravo" }]));
  assert("each record of Model.where() resolves its fields", same(await data("{ viaWhere { name } }", "viaWhere"), [{ name: "bravo" }]));
  assert("each record of an array of records resolves its fields",
    same(await data("{ viaRecords { name } }", "viaRecords"), [{ name: "alpha" }, { name: "bravo" }]));
  assert("each record of an array of records answers a snake_case field",
    same(await data("{ viaRecords { secret_note } }", "viaRecords"), [{ secret_note: "s0" }, { secret_note: "s1" }]));

  assert("a false field in a list stays false",
    same(await data("{ viaRows { name active } }", "viaRows"), [{ name: "alpha", active: true }, { name: "bravo", active: false }]));
  assert("a false field stays false", same(await data("{ viaRow { active } }", "viaRow"), { active: false }));

  const undeclared = 'Cannot query field "hidden_hash" on type "GqlSelItem".';
  await refused("an undeclared field on a DatabaseResult is refused", "{ viaFetch { name hidden_hash } }", undeclared);
  await refused("an undeclared field on an ORM record is refused", "{ viaFind { hidden_hash } }", undeclared);
  await refused("an undeclared field in a fragment is refused",
    "{ viaFetch { ...F } } fragment F on GqlSelItem { name hidden_hash }", undeclared);
  await refused("an undeclared field in an inline fragment is refused",
    "{ viaFetch { ... on GqlSelItem { hidden_hash } } }", undeclared);

  await refused("a list field with no selection set is refused", "{ viaFetch }",
    'Field "viaFetch" of type "[GqlSelItem]" must have a selection of subfields.');
  await refused("an object field with no selection set is refused", "{ viaFind }",
    'Field "viaFind" of type "GqlSelItem" must have a selection of subfields.');

  assert("a scalar field is still answered", (await data("{ itemCount }", "itemCount")) === 2);
  const typename = (await data("{ viaFind { __typename name } }", "viaFind")) as { name?: unknown };
  assert("__typename is still accepted", typename?.name === "alpha", show(typename));

  defaultRouter.addRoute({
    method: "POST",
    pattern: ENDPOINT,
    secure: false,
    handler: async (req: any, res: any) => {
      const body = (req.body ?? {}) as { query?: string };
      res.json(await gql.execute(body.query ?? ""));
    },
  });
  const client = new TestClient();
  for (const field of ["viaFetch", "viaFind", "viaAll"]) {
    const r = await client.post(ENDPOINT, { json: { query: `{ ${field} { name } }` } });
    const leaked = ["secret_note", "s0", "hidden_hash", "h-alpha"].filter((s) => r.body.includes(s));
    assert(`HTTP ${field}: only the selected field is sent`, r.status === 200 && r.body.includes("alpha") && leaked.length === 0,
      `status=${r.status} leaked=${leaked} body=${r.body}`);
  }
  for (const query of ["{ viaFetch }", "{ viaFind }", "{ viaFetch { name hidden_hash } }", "{ viaFind { hidden_hash } }"]) {
    const r = await client.post(ENDPOINT, { json: { query } });
    assert(`HTTP ${query}: refused, nothing undeclared sent`,
      r.status === 200 && !r.body.includes("h-alpha") && r.body.includes('"errors"'), `status=${r.status} body=${r.body}`);
  }
} finally {
  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n  ${pass} passed, ${fail} failed\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
