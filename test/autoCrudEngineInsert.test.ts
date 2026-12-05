/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * AutoCrud POST builds its INSERT for the engine the app is actually on.
 *
 * The POST handler read the engine from `adapter.constructor.name`. An app's
 * adapter is the CachedDatabaseAdapter wrapper that initDatabase() binds, whose
 * name never names the engine (and the published bundle renames it, the
 * tina4-nodejs#227 shape), so every engine got `... RETURNING <pk>`. MySQL and
 * SQL Server reject RETURNING, so POST answered 500 on both.
 *
 * Each engine runs a REAL server in its own process with TINA4_DATABASE_URL set,
 * the model table created by the server's own model sync, and a real JWT. No
 * doubles. Live engines: the lab PostgreSQL, MySQL and SQL Server.
 */
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getToken } from "../packages/core/src/auth.ts";
import { createAdapterFromUrl, adapterExecute, adapterTableExists } from "../packages/orm/src/index.ts";
import { freePort } from "./freePort.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    pass++;
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
  } else {
    fail++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

function tcpReachable(host: string, port: number): Promise<boolean> {
  return new Promise((res) => {
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean) => { socket.destroy(); res(ok); };
    socket.setTimeout(1500);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

const env = process.env;
const enc = encodeURIComponent;
const SECRET = "autocrud-engine-insert-test-secret-0123456789";
process.env.TINA4_SECRET = SECRET;
const TABLE = "autocrud_engine_probe";
const REPO = resolve(import.meta.dirname, "..");
const ORM_SRC = join(REPO, "packages", "orm", "src");

const engines = [
  {
    engine: "postgres", host: env.TINA4_TEST_PG_HOST ?? "127.0.0.1", port: parseInt(env.TINA4_TEST_PG_PORT ?? "55432", 10),
    url: () => `postgres://${enc(env.TINA4_TEST_PG_USERNAME ?? "tina4")}:${enc(env.TINA4_TEST_PG_PASSWORD ?? "tina4")}` +
      `@${env.TINA4_TEST_PG_HOST ?? "127.0.0.1"}:${env.TINA4_TEST_PG_PORT ?? "55432"}/${env.TINA4_TEST_PG_DB ?? "tina4_node"}`,
  },
  {
    engine: "mysql", host: env.TINA4_TEST_MYSQL_HOST ?? "127.0.0.1", port: parseInt(env.TINA4_TEST_MYSQL_PORT ?? "3306", 10),
    url: () => `mysql://${enc(env.TINA4_TEST_MYSQL_USERNAME ?? "tina4")}:${enc(env.TINA4_TEST_MYSQL_PASSWORD ?? "tina4")}` +
      `@${env.TINA4_TEST_MYSQL_HOST ?? "127.0.0.1"}:${env.TINA4_TEST_MYSQL_PORT ?? "3306"}/${env.TINA4_TEST_MYSQL_DB ?? "tina4_test"}`,
  },
  {
    engine: "mssql", host: env.TINA4_TEST_MSSQL_HOST ?? "127.0.0.1", port: parseInt(env.TINA4_TEST_MSSQL_PORT ?? "1433", 10),
    url: () => `mssql://${enc(env.TINA4_TEST_MSSQL_USERNAME ?? "sa")}:${enc(env.TINA4_TEST_MSSQL_PASSWORD ?? "TinaSQL123!Secure")}` +
      `@${env.TINA4_TEST_MSSQL_HOST ?? "127.0.0.1"}:${env.TINA4_TEST_MSSQL_PORT ?? "1433"}/${env.TINA4_TEST_MSSQL_DB ?? "tina4_test"}`,
  },
];

async function dropTable(url: string): Promise<void> {
  const db = await createAdapterFromUrl(url);
  try {
    if (await adapterTableExists(db, TABLE)) await adapterExecute(db, `DROP TABLE ${TABLE}`);
  } finally {
    try { await (db as { closeAsync?: () => Promise<void> }).closeAsync?.(); } catch { /* gone */ }
    try { db.close(); } catch { /* gone */ }
  }
}

/** A throwaway project holding one autoCrud model, served by a real child server. */
async function startProject(url: string, port: number): Promise<{ child: ChildProcess; root: string }> {
  const root = mkdtempSync(join(tmpdir(), "tina4-autocrud-engine-"));
  mkdirSync(join(root, "src/models"), { recursive: true });
  mkdirSync(join(root, "src/routes"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeFileSync(join(root, "src/models/EngineProbe.ts"), `import { BaseModel } from "${pathToFileURL(join(ORM_SRC, "baseModel.js")).href}";

export default class EngineProbe extends BaseModel {
  static tableName = "${TABLE}";
  static autoCrud = true;
  static fields = {
    id: { type: "integer" as const, primaryKey: true, autoIncrement: true },
    name: { type: "string" as const, required: true, maxLength: 20 },
  };
}
`);
  const serverUrl = pathToFileURL(join(REPO, "packages/core/src/index.ts")).href;
  writeFileSync(join(root, "server.ts"), `
import { startServer } from ${JSON.stringify(serverUrl)};
process.chdir(${JSON.stringify(root)});
await startServer({ port: Number(process.env.PORT), basePath: ${JSON.stringify(root)} });
console.log("TEST-SERVER-READY");
`);
  const child = spawn(process.execPath, ["--import", "tsx", join(root, "server.ts")], {
    cwd: REPO,
    env: {
      ...process.env, PORT: String(port), TINA4_DATABASE_URL: url, TINA4_SECRET: SECRET, TINA4_DEBUG: "false",
      TINA4_NO_BROWSER: "true", TINA4_NO_AI_PORT: "true", TINA4_OVERRIDE_CLIENT: "true", TINA4_RATE_LIMIT: "100000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout!.on("data", (c) => { out += c; });
  child.stderr!.on("data", (c) => { out += c; });
  await new Promise<void>((ready, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start")), 90000);
    const poll = setInterval(() => {
      if (out.includes("TEST-SERVER-READY")) { clearInterval(poll); clearTimeout(timer); ready(); }
    }, 50);
    child.on("exit", () => { clearInterval(poll); clearTimeout(timer); reject(new Error("server exited")); });
  });
  return { child, root };
}

function request(port: number, method: string, path: string, token: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((done, reject) => {
    const req = http.request({
      hostname: "127.0.0.1", port, path, method,
      headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json: any = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* not JSON */ }
        done({ status: res.statusCode ?? 0, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

async function run(): Promise<void> {
  console.log("\npost_through_the_public_factory_uses_the_engine_insert_syntax");
  const token = getToken({ sub: "autocrud-engine-insert" }, 3600);
  for (const target of engines) {
    if (!(await tcpReachable(target.host, target.port))) {
      console.log(`  \x1b[33mSKIP\x1b[0m [needs:${target.engine}] not reachable at ${target.host}:${target.port}`);
      continue;
    }
    const url = target.url();
    await dropTable(url);
    const port = await freePort();
    let started: { child: ChildProcess; root: string } | null = null;
    try {
      started = await startProject(url, port);
      const first = await request(port, "POST", `/api/${TABLE}`, token, { name: "first" });
      const second = await request(port, "POST", `/api/${TABLE}`, token, { name: "second" });
      check(`${target.engine}: POST answers 201`, first.status === 201 && second.status === 201,
        `${first.status} ${second.status}`);
      const id1 = Number(first.json?.data?.id);
      const id2 = Number(second.json?.data?.id);
      check(`${target.engine}: each POST returns its own new row`,
        first.json?.data?.name === "first" && second.json?.data?.name === "second" &&
          Number.isInteger(id1) && Number.isInteger(id2) && id1 !== id2);
      const read = await request(port, "GET", `/api/${TABLE}/${id2}`, token);
      check(`${target.engine}: the returned id reads back the row`, read.status === 200 && read.json?.data?.name === "second",
        String(read.status));
    } catch {
      // Not the error text: the URL carries the lab credentials.
      check(`${target.engine}: AutoCrud server through the public factory`, false, "threw");
    } finally {
      started?.child.kill("SIGKILL");
      if (started) { try { rmSync(started.root, { recursive: true, force: true }); } catch { /* Windows */ } }
      await dropTable(url).catch(() => undefined);
    }
  }
  console.log(`\nautoCrudEngineInsert: ${pass} passed, ${fail} failed`);
  exitOnceDrained(fail === 0 ? 0 : 1);
}

run().catch(() => {
  console.error("autoCrudEngineInsert crashed: service operation failed");
  exitOnceDrained(1);
});
