/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * PAGE-DEC-01 pagination clamp + cap — feature 24 (pagination_contract.json).
 *
 * The audit's PAGE-NEGATIVE-OFFSET finding: `page < 1` was NOT clamped in
 * Python/Ruby/Node's AutoCrud list handler, so `offset = (page - 1) * limit`
 * handed the driver a NEGATIVE offset — a hard ERROR on PostgreSQL ("OFFSET
 * must not be negative") and a silent 0-offset on SQLite (still wrong: the
 * envelope reported page:0). PAGE-NO-MAX-LIMIT: Node's own AutoCrud list
 * honoured an oversized ?limit=/?per_page= verbatim — a client could request
 * the whole table in one query.
 *
 * PAGE-DEC-01 (OWNER-DECISIONS.md Batch 4): clamp page >= 1 (so offset is
 * never negative) and cap the per-page size at DEFAULT_ROW_CAP (100 — the
 * same row cap Database.fetch()/BaseModel.all() already default to).
 *
 * Real SQLite (always) + real PostgreSQL :55432 tina4/tina4 (when reachable,
 * TINA4_TEST_PG_* to relocate; a skip is a hard failure under
 * TINA4_REQUIRE_SERVICES) through the REAL AutoCrud list handler, dispatched by
 * TestClient through the real front controller - so the query string is
 * PARSED by the server, exactly as a live request's is. No mocks. The page=0
 * case is the one that matters on PostgreSQL: before the fix it is a genuine
 * driver ERROR, not just a wrong number.
 *
 * PAGE-DEC-01 completed (3.13.171): the lower bounds (limit >= 1, offset >= 0),
 * the 2^53-1 offset ceiling and the non-numeric fallback. Node's AutoCrud reads
 * ?limit= for the page size, never ?per_page= (a known gap,
 * IMPLEMENTATION-3.13.99.md), and its default page size is 100, not 10, so the
 * cases here use ?limit= and compare against Node's own default.
 *
 * Mutation-proof (manual): revert `Math.max(options.page ?? 1, 1)` back to
 * `options.page ?? 1` in packages/orm/src/query.ts and
 * "page_zero_clamps_to_page_one" goes RED on postgres with "OFFSET must not
 * be negative" surfaced through the response; restore it and it is GREEN.
 *
 * Run with: npx tsx test/paginationClampContract.test.ts
 */
import {
  generateCrudRoutes,
  initDatabase,
  getAdapter,
  adapterExecute,
  bindDatabase,
  createAdapterFromUrl,
  closeDatabase,
  BaseModel,
  Database,
  buildQuery,
} from "../packages/orm/src/index.ts";
import type { DiscoveredModel } from "../packages/orm/src/index.ts";
import { TestClient, defaultRouter } from "../packages/core/src/index.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import net from "node:net";
import { exitOnceDrained } from "../packages/core/src/server.ts";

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

console.log("=== Pagination clamp + cap (feature 24, PAGE-DEC-01) ===\n");

const PG_HOST = process.env.TINA4_TEST_PG_HOST ?? "127.0.0.1";
const PG_PORT = parseInt(process.env.TINA4_TEST_PG_PORT ?? "55432", 10);
const PG_USER = process.env.TINA4_TEST_PG_USERNAME ?? "tina4";
const PG_PASS = process.env.TINA4_TEST_PG_PASSWORD ?? "tina4";
const PG_DB = process.env.TINA4_TEST_PG_DB ?? "tina4_node";
const pgUrl = (): string => `postgres://${PG_USER}:${PG_PASS}@${PG_HOST}:${PG_PORT}/${PG_DB}`;

const requireServices = /^(1|true|yes|on)$/i.test(process.env.TINA4_REQUIRE_SERVICES ?? "");

function tcpReachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(2000);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

const model: DiscoveredModel = {
  filePath: "src/models/PageClampWidget.ts",
  definition: {
    tableName: "page_clamp_widget",
    fields: {
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      name: { type: "string", required: true },
    },
  },
};

async function seed(engine: "sqlite" | "postgres", rows = 5): Promise<void> {
  const adapter = getAdapter();
  await adapterExecute(adapter, `DROP TABLE IF EXISTS "page_clamp_widget"`);
  const ddl =
    engine === "postgres"
      ? `CREATE TABLE "page_clamp_widget" (id SERIAL PRIMARY KEY, name TEXT NOT NULL)`
      : `CREATE TABLE "page_clamp_widget" (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)`;
  await adapterExecute(adapter, ddl);
  for (let i = 0; i < rows; i++) {
    await adapterExecute(adapter, `INSERT INTO "page_clamp_widget" (name) VALUES (?)`, [`w${i}`]);
  }
}

const MAX_OFFSET = 9007199254740991; // 2^53-1, the same ceiling in all four frameworks

/** GET the list route through the real front controller; the server parses the query string. */
async function list(query: string): Promise<{ statusCode: number; body: any }> {
  const r = await new TestClient().get(`/api/page_clamp_widget?${query}`);
  let body: any = r.body;
  try { body = JSON.parse(r.body); } catch { /* leave raw */ }
  return { statusCode: r.status, body };
}

const names = (body: any): string[] => (Array.isArray(body?.records) ? body.records.map((r: any) => r.name) : []);

/** A real ORM model over the same table, for the ModelCollection producer. */
class PageClampWidgetModel extends BaseModel {
  static tableName = "page_clamp_widget";
  static fields = {
    id: { type: "integer" as const, primaryKey: true, autoIncrement: true },
    name: { type: "string" as const, required: true },
  };
}

async function runCases(engine: "sqlite" | "postgres", db: Database): Promise<void> {
  await seed(engine);
  defaultRouter.clear();
  for (const route of generateCrudRoutes([model])) defaultRouter.addRoute(route);

  // page_zero_clamps_to_page_one (limit=, not per_page= - see the NOTE below;
  // Node's AutoCrud list only reads ?limit= for the per-page size)
  for (const badPage of ["0", "-3"]) {
    const { statusCode, body } = await list(`page=${badPage}&limit=10`);
    assert(
      `[${engine}] page_zero_clamps_to_page_one: page=${badPage} must not error`,
      statusCode === 200,
      `got ${statusCode}: ${JSON.stringify(body)}`,
    );
    assert(
      `[${engine}] page_zero_clamps_to_page_one: page=${badPage} -> envelope page 1`,
      body?.page === 1,
      `got page=${JSON.stringify(body?.page)}`,
    );
    assert(
      `[${engine}] page_zero_clamps_to_page_one: page=${badPage} -> envelope offset 0`,
      body?.offset === 0,
      `got offset=${JSON.stringify(body?.offset)}`,
    );
    assert(
      `[${engine}] page_zero_clamps_to_page_one: page=${badPage} -> all 5 rows`,
      Array.isArray(body?.records) && body.records.length === 5,
      `got ${JSON.stringify(body?.records?.length)}`,
    );
  }

  // oversized_per_page_is_capped
  //
  // NOTE (out-of-scope drift, reported not fixed): Node's parseQueryString()
  // reads ?page=/?limit=/?offset= but never ?per_page= as an input alias
  // (unlike Python/PHP/Ruby, which all accept per_page as a limit fallback) -
  // measured while writing this suite. That is a distinct, pre-existing parity
  // gap outside PAGE-DEC-01's scope (clamp + cap only), so this case drives
  // the one query param Node's AutoCrud list actually reads for the per-page
  // size - ?limit= - matching the audit's exact measurement ("Node's AutoCrud
  // list honours ?limit=1000000 verbatim"). A ?per_page= assertion here would
  // be a false positive: the param is silently dropped and the handler falls
  // through to the same default (100) with or without the cap fix.
  {
    const { statusCode, body } = await list("limit=1000000");
    assert(`[${engine}] oversized_per_page_is_capped: responds 200`, statusCode === 200, String(statusCode));
    assert(
      `[${engine}] oversized_per_page_is_capped: limit capped at 100`,
      body?.limit === 100,
      `got limit=${JSON.stringify(body?.limit)}`,
    );
    assert(
      `[${engine}] oversized_per_page_is_capped: per_page capped at 100`,
      body?.per_page === 100,
      `got per_page=${JSON.stringify(body?.per_page)}`,
    );
  }

  // negative_offset_clamps_to_zero (PAGE-DEC-01 lower bound): a direct ?offset=-5
  // is clamped to 0 before it reaches SQL - never a negative OFFSET to the driver.
  for (const badOffset of ["-5", "-100"]) {
    const { statusCode, body } = await list(`offset=${badOffset}&limit=10`);
    assert(
      `[${engine}] negative_offset_clamps_to_zero: offset=${badOffset} must not error`,
      statusCode === 200,
      `got ${statusCode}: ${JSON.stringify(body)}`,
    );
    assert(
      `[${engine}] negative_offset_clamps_to_zero: offset=${badOffset} -> envelope offset 0`,
      body?.offset === 0,
      `got offset=${JSON.stringify(body?.offset)}`,
    );
    assert(
      `[${engine}] negative_offset_clamps_to_zero: offset=${badOffset} -> envelope page 1`,
      body?.page === 1,
      `got page=${JSON.stringify(body?.page)}`,
    );
    assert(
      `[${engine}] negative_offset_clamps_to_zero: offset=${badOffset} -> all 5 rows`,
      Array.isArray(body?.records) && body.records.length === 5,
      `got ${JSON.stringify(body?.records?.length)}`,
    );
  }

  // zero_or_negative_limit_clamps_to_one (PAGE-DEC-01 lower bound): a direct
  // ?limit=0 (or negative) is clamped to 1 - a sane one-row page.
  for (const badLimit of ["0", "-5"]) {
    const { statusCode, body } = await list(`limit=${badLimit}`);
    assert(
      `[${engine}] zero_or_negative_limit_clamps_to_one: limit=${badLimit} must not error`,
      statusCode === 200,
      `got ${statusCode}: ${JSON.stringify(body)}`,
    );
    assert(
      `[${engine}] zero_or_negative_limit_clamps_to_one: limit=${badLimit} -> envelope limit 1`,
      body?.limit === 1,
      `got limit=${JSON.stringify(body?.limit)}`,
    );
    assert(
      `[${engine}] zero_or_negative_limit_clamps_to_one: limit=${badLimit} -> envelope per_page 1`,
      body?.per_page === 1,
      `got per_page=${JSON.stringify(body?.per_page)}`,
    );
    assert(
      `[${engine}] zero_or_negative_limit_clamps_to_one: limit=${badLimit} -> 1 row`,
      Array.isArray(body?.records) && body.records.length === 1,
      `got ${JSON.stringify(body?.records?.length)}`,
    );
    assert(
      `[${engine}] zero_or_negative_limit_clamps_to_one: limit=${badLimit} -> total stays 5`,
      body?.total === 5,
      `got total=${JSON.stringify(body?.total)}`,
    );
  }
  // huge_offset_clamps: an offset past 2^53-1, sent directly or derived from a
  // huge ?page=, is clamped to 9007199254740991 instead of reaching the driver.
  for (const query of ["offset=99999999999999999999&limit=10", "page=99999999999999999999&limit=10"]) {
    const { statusCode, body } = await list(query);
    assert(`[${engine}] huge_offset_clamps: ${query} must not error`, statusCode === 200, `got ${statusCode}: ${JSON.stringify(body)}`);
    assert(`[${engine}] huge_offset_clamps: ${query} -> offset ${MAX_OFFSET}`, body?.offset === MAX_OFFSET, `got offset=${JSON.stringify(body?.offset)}`);
    assert(`[${engine}] huge_offset_clamps: ${query} -> limit 10`, body?.limit === 10, `got limit=${JSON.stringify(body?.limit)}`);
    assert(`[${engine}] huge_offset_clamps: ${query} -> page from the clamped offset`,
      body?.page === Math.floor(MAX_OFFSET / 10) + 1, `got page=${JSON.stringify(body?.page)}`);
    assert(`[${engine}] huge_offset_clamps: ${query} -> no rows, true total`,
      names(body).length === 0 && body?.total === 5, `got ${JSON.stringify(body?.records)} total=${body?.total}`);
  }

  // huge_offset_with_limit_one_reports_a_representable_page: with the offset at
  // 2^53-1 and a one-row page, floor(offset / limit) + 1 is 2^53, which the
  // strict JSON encoder refuses. PAGE-DEC-01 (clamp, never refuse): the
  // reported page is capped at 2^53-1 too.
  for (const query of ["offset=99999999999999999999&limit=1", "page=99999999999999999999&limit=1"]) {
    const { statusCode, body } = await list(query);
    assert(`[${engine}] huge_offset_with_limit_one_reports_a_representable_page: ${query} must not error`,
      statusCode === 200, `got ${statusCode}: ${JSON.stringify(body).slice(0, 200)}`);
    assert(`[${engine}] huge_offset_with_limit_one_reports_a_representable_page: ${query} -> offset, limit, page`,
      body?.offset === MAX_OFFSET && body?.limit === 1 && body?.page === MAX_OFFSET,
      `got offset=${body?.offset} limit=${body?.limit} page=${body?.page}`);
    assert(`[${engine}] huge_offset_with_limit_one_reports_a_representable_page: ${query} -> no rows, true total`,
      names(body).length === 0 && body?.total === 5, `got ${JSON.stringify(body?.records)} total=${body?.total}`);
  }

  // to_paginate_caps_a_huge_page: both envelope producers - DatabaseResult
  // (db.fetch) and ModelCollection (the ORM reads) - and buildQuery()'s
  // returned page cap at 2^53-1 for a direct caller too.
  {
    const fetched = (await db.fetch(`SELECT * FROM "page_clamp_widget"`, [], 1, MAX_OFFSET)).toPaginate();
    assert(`[${engine}] to_paginate_caps_a_huge_page: DatabaseResult page`,
      fetched.page === MAX_OFFSET && fetched.offset === MAX_OFFSET, `got page=${fetched.page} offset=${fetched.offset}`);
    const collected = (await PageClampWidgetModel.all(1, MAX_OFFSET)).toPaginate();
    assert(`[${engine}] to_paginate_caps_a_huge_page: ModelCollection page`,
      collected.page === MAX_OFFSET && collected.offset === MAX_OFFSET, `got page=${collected.page} offset=${collected.offset}`);
    const built = buildQuery("page_clamp_widget", { page: 1e20, limit: 1 });
    assert(`[${engine}] to_paginate_caps_a_huge_page: buildQuery page`,
      built.page === MAX_OFFSET && built.offset === MAX_OFFSET, `got page=${built.page} offset=${built.offset}`);
  }

  // offset_with_zero_limit_is_not_an_error: ten rows; ?offset=7&limit=0 is a
  // one-row page at offset 7 (w7). The offset->page conversion divides by the
  // limit, so an unfloored zero divisor gave a NaN page.
  await seed(engine, 10);
  {
    const { statusCode, body } = await list("offset=7&limit=0&sort=id");
    assert(`[${engine}] offset_with_zero_limit_is_not_an_error: responds 200`, statusCode === 200, `got ${statusCode}: ${JSON.stringify(body)}`);
    assert(`[${engine}] offset_with_zero_limit_is_not_an_error: limit 1, offset 7, page 8`,
      body?.limit === 1 && body?.offset === 7 && body?.page === 8,
      `got limit=${body?.limit} offset=${body?.offset} page=${body?.page}`);
    assert(`[${engine}] offset_with_zero_limit_is_not_an_error: the row at offset 7`,
      JSON.stringify(names(body)) === '["w7"]' && body?.total === 10, `got ${JSON.stringify(names(body))} total=${body?.total}`);
  }

  // non_numeric_limit_falls_back_to_default: twelve rows; ?limit=abc (and a
  // non-numeric ?offset= / ?page=) is the default page, never a 500 -
  // parseInt("abc") is NaN, and Math.max(1, NaN) is NaN. Node's default page
  // size is 100 (a known gap; Python/PHP/Ruby use 10), so the expectation is
  // whatever a request with no ?limit= gets.
  await seed(engine, 12);
  {
    const baseline = await list("sort=id");
    for (const query of ["limit=abc", "offset=abc", "page=abc", "limit=abc&offset=abc&page=abc"]) {
      const { statusCode, body } = await list(`${query}&sort=id`);
      assert(`[${engine}] non_numeric_limit_falls_back_to_default: ${query} must not error`, statusCode === 200, `got ${statusCode}: ${JSON.stringify(body)}`);
      assert(`[${engine}] non_numeric_limit_falls_back_to_default: ${query} -> the default page`,
        body?.limit === 100 && body?.per_page === 100 && body?.offset === 0 && body?.page === 1
          && body?.total === 12 && JSON.stringify(names(body)) === JSON.stringify(names(baseline.body)) && names(body).length === 12,
        `got limit=${body?.limit} offset=${body?.offset} page=${body?.page} rows=${names(body).length} total=${body?.total}`);
    }
  }
}

async function main(): Promise<void> {
  // --- sqlite (always) ---
  const tmpDir = mkdtempSync(join(tmpdir(), "tina4-pageclamp-"));
  const sqliteDb = await initDatabase({ url: `sqlite:///${join(tmpDir, "pageclamp.db")}` });
  try {
    await runCases("sqlite", sqliteDb);
  } finally {
    closeDatabase();
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // --- postgres (when reachable; a hard failure under TINA4_REQUIRE_SERVICES) ---
  const reachable = await tcpReachable(PG_HOST, PG_PORT);
  if (!reachable) {
    if (requireServices) {
      console.error(`\n  \x1b[31mSKIP-AS-FAIL\x1b[0m no reachable postgres at ${PG_HOST}:${PG_PORT} (set TINA4_TEST_PG_*)`);
      process.exit(1);
    }
    console.log(`\n  \x1b[33mSKIP\x1b[0m no reachable postgres at ${PG_HOST}:${PG_PORT} (set TINA4_TEST_PG_*)`);
  } else {
    const adapter = await createAdapterFromUrl(pgUrl());
    bindDatabase(adapter);
    try {
      await runCases("postgres", new Database(adapter));
    } finally {
      try {
        await adapterExecute(getAdapter(), `DROP TABLE IF EXISTS "page_clamp_widget"`);
      } catch {
        // best effort
      }
      closeDatabase();
    }
  }

  console.log(`\n${"=".repeat(50)}`);
  console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
  console.log(`${"=".repeat(50)}\n`);
  exitOnceDrained(fail > 0 ? 1 : 0);
}

await main();
