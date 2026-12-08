/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * response(model) / res.json(model) serialise an ORM model, a list of models
 * and a DatabaseResult without the caller calling toDict() by hand: each
 * carries toResponseData() (ADR-0050). Real SQLite rows, the real
 * DatabaseResult, and the framework's own createResponse() over a real socket.
 * Run with: npx tsx test/response-autoserialize.test.ts
 */
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createResponse, commitResponse } from "../packages/core/src/index.ts";
import { BaseModel, initDatabase, closeDatabase } from "../packages/orm/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import { removeDirRetrying } from "./_tempDir.ts";

let pass = 0;
let fail = 0;

function assert(name: string, condition: boolean, detail = "") {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}

type Got = { status: number; type: string | undefined; body: string };

/** Run the probe as a handler over a real socket and commit once, as the dispatcher does. */
async function serve(probe: (response: ReturnType<typeof createResponse>) => unknown): Promise<Got> {
  const server = http.createServer(async (_req, res) => {
    const response = createResponse(res);
    await probe(response);
    await commitResponse(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    return await new Promise<Got>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/" }, (resp) => {
        const chunks: Buffer[] = [];
        resp.on("data", (c: Buffer) => chunks.push(c));
        resp.on("end", () => resolve({ status: resp.statusCode ?? 0, type: resp.headers["content-type"], body: Buffer.concat(chunks).toString("utf8") }));
      }).on("error", reject);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

class Thing extends BaseModel {
  static tableName = "things";
  static fields = {
    id: { type: "integer" as const, primaryKey: true, autoIncrement: true },
    name: { type: "string" as const },
    active: { type: "integer" as const },
  };
}

const dir = mkdtempSync(join(tmpdir(), "tina4-autoser-"));
const db = await initDatabase({ url: `sqlite:///${join(dir, "t.db").replace(/\\/g, "/")}` });
await db.execute("CREATE TABLE things (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, active INTEGER)");
await db.execute("INSERT INTO things (name, active) VALUES (?, ?)", ["alpha", 1]);
await db.execute("INSERT INTO things (name, active) VALUES (?, ?)", ["beta", 0]);

try {
  const one = await Thing.findById(1);
  let r = await serve((res) => res(one));
  assert("model -> JSON content type", r.type === "application/json", String(r.type));
  assert("model -> serialized body", r.body === '{"id":1,"name":"alpha","active":1}', r.body);

  const many = await Thing.all();
  r = await serve((res) => res(many));
  assert("list[model] -> JSON array", r.body === '[{"id":1,"name":"alpha","active":1},{"id":2,"name":"beta","active":0}]', r.body);

  const rows = await db.fetch("SELECT id FROM things ORDER BY id");
  r = await serve((res) => res(rows));
  assert("DatabaseResult -> records array", r.body === '[{"id":1},{"id":2}]', r.body);

  r = await serve((res) => res.json(one));
  assert("json(model) -> serialized", r.body === '{"id":1,"name":"alpha","active":1}', r.body);

  r = await serve((res) => res.json({ user: one, rows }));
  assert("a model and a result nested in a structure serialise in place",
    r.body === '{"user":{"id":1,"name":"alpha","active":1},"rows":[{"id":1},{"id":2}]}', r.body);

  r = await serve((res) => res({ ok: true }));
  assert("plain object unchanged", r.body === '{"ok":true}', r.body);

  r = await serve((res) => res("<h1>hi</h1>"));
  assert("a string is text/plain and unchanged (no markup sniffing, ADR-0050)",
    r.body === "<h1>hi</h1>" && r.type === "text/plain; charset=utf-8", `${r.type} ${r.body}`);
} finally {
  closeDatabase();
  removeDirRetrying(dir);
}

console.log(`\n${"=".repeat(50)}`);
console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
console.log(`${"=".repeat(50)}\n`);
exitOnceDrained(fail > 0 ? 1 : 0);
