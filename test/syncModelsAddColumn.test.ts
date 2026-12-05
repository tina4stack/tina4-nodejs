/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * syncModels() adds a model's new fields to an existing table on every engine.
 *
 * The CachedDatabaseAdapter that initDatabase() binds always had SQLite's legacy
 * getTableColumns()/addColumn() helpers, answering [] / doing nothing when the
 * wrapped adapter lacked them. syncModels() takes the SQLite path when those
 * helpers exist, so on PostgreSQL, MySQL and SQL Server it read "no columns",
 * "added" every field (logging `Added column` for each, even the primary key)
 * and changed nothing. The engine-aware ALTER it should have used was never
 * reached, and it quoted identifiers and spelled ADD COLUMN the PostgreSQL way.
 *
 * The tracking-table upgrade probes the same helpers, so an older tracking table
 * (`name` + `applied_at`) was not recognised there either, and migrate() re-ran
 * a migration it had already applied.
 *
 * Real engines only, through the public initDatabase(). SQLite always runs; the
 * lab PostgreSQL, MySQL and SQL Server run when reachable.
 */
import net from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initDatabase, closeDatabase, getAdapter, syncModels, migrate,
  adapterColumns, adapterCreateTable, adapterExecute, adapterTableExists,
} from "../packages/orm/src/index.ts";
import type { FieldDefinition } from "../packages/orm/src/types.ts";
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
const TABLE = "sync_add_column_probe";
const LEGACY_TARGET = "sync_legacy_probe";
const tmp = mkdtempSync(join(tmpdir(), "tina4-sync-add-column-"));

const engines: Array<{ engine: string; host?: string; port?: number; url: string }> = [
  { engine: "sqlite", url: `sqlite:///${join(tmp, "sync.db")}` },
  {
    engine: "postgres", host: env.TINA4_TEST_PG_HOST ?? "127.0.0.1", port: parseInt(env.TINA4_TEST_PG_PORT ?? "55432", 10),
    url: `postgres://${enc(env.TINA4_TEST_PG_USERNAME ?? "tina4")}:${enc(env.TINA4_TEST_PG_PASSWORD ?? "tina4")}` +
      `@${env.TINA4_TEST_PG_HOST ?? "127.0.0.1"}:${env.TINA4_TEST_PG_PORT ?? "55432"}/${env.TINA4_TEST_PG_DB ?? "tina4_node"}`,
  },
  {
    engine: "mysql", host: env.TINA4_TEST_MYSQL_HOST ?? "127.0.0.1", port: parseInt(env.TINA4_TEST_MYSQL_PORT ?? "3306", 10),
    url: `mysql://${enc(env.TINA4_TEST_MYSQL_USERNAME ?? "tina4")}:${enc(env.TINA4_TEST_MYSQL_PASSWORD ?? "tina4")}` +
      `@${env.TINA4_TEST_MYSQL_HOST ?? "127.0.0.1"}:${env.TINA4_TEST_MYSQL_PORT ?? "3306"}/${env.TINA4_TEST_MYSQL_DB ?? "tina4_test"}`,
  },
  {
    engine: "mssql", host: env.TINA4_TEST_MSSQL_HOST ?? "127.0.0.1", port: parseInt(env.TINA4_TEST_MSSQL_PORT ?? "1433", 10),
    url: `mssql://${enc(env.TINA4_TEST_MSSQL_USERNAME ?? "sa")}:${enc(env.TINA4_TEST_MSSQL_PASSWORD ?? "TinaSQL123!Secure")}` +
      `@${env.TINA4_TEST_MSSQL_HOST ?? "127.0.0.1"}:${env.TINA4_TEST_MSSQL_PORT ?? "1433"}/${env.TINA4_TEST_MSSQL_DB ?? "tina4_test"}`,
  },
];

const ID: FieldDefinition = { type: "integer", primaryKey: true, autoIncrement: true };
const fields: Record<string, FieldDefinition> = {
  id: ID,
  flag: { type: "boolean", default: true },
  label: { type: "string", maxLength: 20, default: "none" },
  created_at: { type: "datetime", default: "now" },
};
const model = { definition: { tableName: TABLE, fields }, filePath: "SyncProbe.ts", modelClass: null } as any;

/** Run syncModels() and return the `Added column` lines it logged. */
async function syncAndCollect(): Promise<string[]> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try {
    await syncModels([model]);
  } finally {
    console.log = log;
  }
  return lines.filter((l) => l.includes("Added column")).map((l) => l.trim().replace(`Added column: ${TABLE}.`, ""));
}

async function dropTable(): Promise<void> {
  const db = getAdapter();
  if (await adapterTableExists(db, TABLE)) await adapterExecute(db, `DROP TABLE ${TABLE}`);
}

async function run(): Promise<void> {
  console.log("\nsync_models_adds_new_fields_to_an_existing_table");
  for (const target of engines) {
    if (target.host && !(await tcpReachable(target.host, target.port!))) {
      console.log(`  \x1b[33mSKIP\x1b[0m [needs:${target.engine}] not reachable at ${target.host}:${target.port}`);
      continue;
    }
    try {
      await initDatabase({ url: target.url });
    } catch {
      // Not the error text: the URL carries the lab credentials.
      check(`${target.engine}: connect`, false, "threw");
      continue;
    }
    try {
      // SQL Server is left out: the upgrade's own ADD spelling there is a
      // separate defect, not this one.
      if (target.engine !== "mssql") {
        try {
          const db = getAdapter();
          const migs = join(tmp, `migs-${target.engine}`);
          mkdirSync(migs, { recursive: true });
          writeFileSync(join(migs, "000001_sync_probe.sql"), `CREATE TABLE ${LEGACY_TARGET} (id INTEGER)`);
          if (await adapterTableExists(db, "tina4_migration")) await adapterExecute(db, "DROP TABLE tina4_migration");
          await adapterCreateTable(db, "tina4_migration", { id: ID, name: { type: "text" }, applied_at: { type: "text" } });
          await adapterExecute(db, "INSERT INTO tina4_migration (name, applied_at) VALUES ('000001_sync_probe', '2026-01-01')");
          const result = await migrate(db, { migrationsDir: migs });
          check(`${target.engine}: an older tracking table is upgraded and its applied migration is not re-run`,
            result.skipped.includes("000001_sync_probe.sql") && result.failed.length === 0 && result.applied.length === 0,
            JSON.stringify(result));
        } catch (err) {
          check(`${target.engine}: migrate() over an older tracking table`, false, String((err as Error)?.message).slice(0, 200));
        }
      }

      await dropTable();
      await adapterCreateTable(getAdapter(), TABLE, { id: ID });

      const added = await syncAndCollect();
      check(`${target.engine}: logs Added column for the three new fields only`,
        JSON.stringify(added) === JSON.stringify(["flag", "label", "created_at"]), JSON.stringify(added));
      const cols = (await adapterColumns(getAdapter(), TABLE)).map((c) => c.name.toLowerCase()).sort();
      check(`${target.engine}: the table now has every model field`,
        JSON.stringify(cols) === JSON.stringify(["created_at", "flag", "id", "label"]), JSON.stringify(cols));

      await adapterExecute(getAdapter(), `INSERT INTO ${TABLE} (label) VALUES ('x')`);
      const again = await syncAndCollect();
      check(`${target.engine}: a second sync adds nothing`, again.length === 0, JSON.stringify(again));
    } catch (err) {
      // A SQL error, not a connect error: it names no credentials.
      check(`${target.engine}: syncModels on an existing table`, false, String((err as Error)?.message).slice(0, 200));
    } finally {
      await dropTable().catch(() => undefined);
      for (const t of ["tina4_migration", LEGACY_TARGET]) {
        await adapterExecute(getAdapter(), `DROP TABLE ${t}`).catch(() => undefined);
      }
      await closeDatabase();
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  console.log(`\nsyncModelsAddColumn: ${pass} passed, ${fail} failed`);
  exitOnceDrained(fail === 0 ? 0 : 1);
}

run().catch(() => {
  console.error("syncModelsAddColumn crashed: service operation failed");
  exitOnceDrained(1);
});
