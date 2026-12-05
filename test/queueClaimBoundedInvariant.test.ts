/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A bounded claim query runs as written — carbonah E003 regression (round 2b).
 *
 * A database-backed queue claims the next pending message with
 * `db.fetchOne(CLAIM_NEXT_PENDING_SQL, ...)`: highest priority first, then the
 * oldest, `LIMIT 1` so the engine hands back one row instead of sorting and
 * returning the whole pending backlog for `fetchOne` to throw away. The queue
 * demo in tina4stack/tina4-demos (nodejs/queue) issues this query; it used to
 * ship in this repo's gallery, which moved out in 3.13.171.
 *
 * What the framework owns here is the Database facade the claim runs through,
 * so that is what this file checks, against a REAL node:sqlite database
 * through the REAL @tina4/orm facade — no doubles anywhere:
 *   - fetchOne() returns the FIRST row of the ordered result (the claim);
 *   - fetchAll() runs the SQL verbatim: the bounded query yields exactly one
 *     row, the unbounded shape yields the whole backlog (the facade neither
 *     drops a LIMIT nor adds a cap of its own).
 * SQLite is the always-available primary engine, so this file never skips.
 *
 * Proven by mutation: make fetchAll() ignore the SQL's LIMIT, cap it at one
 * row, or make fetchOne() return a later row, and a case below goes red.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDatabase } from "@tina4/orm";
import { exitOnceDrained } from "../packages/core/src/server.ts";

// The claim query a database-backed queue issues (the tina4-demos queue demo's).
const CLAIM_NEXT_PENDING_SQL =
  "SELECT * FROM tina4_queue WHERE topic = ? AND status = 'pending' AND available_at <= ? ORDER BY priority DESC, id ASC LIMIT 1";

// The same query without its bound — the NEGATIVE control that proves the
// pending backlog is genuinely larger than one row, so a bounded result of
// exactly one is a real reduction and not an artefact of the data.
const UNBOUNDED_SQL =
  "SELECT * FROM tina4_queue WHERE topic = ? AND status = 'pending' AND available_at <= ? ORDER BY priority DESC, id ASC";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    pass++;
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
  } else {
    fail++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
  }
}

async function run(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "queue_claim_"));
  const db = await initDatabase({ type: "sqlite", path: join(dir, "claim.db") });

  try {
    await db.execute(`CREATE TABLE tina4_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      topic TEXT NOT NULL,
      data TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      priority INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      available_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      reserved_at TEXT
    )`);

    const past = "2026-01-01T00:00:00.000Z";
    const future = "2999-01-01T00:00:00.000Z";
    const ts = "2026-06-01T00:00:00.000Z"; // between past and future

    // id 1: claimable, lowest priority
    // id 2: claimable, TOP priority, oldest of the top-priority pair  -> the winner
    // id 3: claimable, TOP priority, but a higher id than 2           -> loses the tie
    // id 4: priority 9 but not yet available                          -> excluded by available_at
    // id 5: priority 9 but already completed                          -> excluded by status
    // id 6: priority 9 but a different topic                          -> excluded by topic
    const rows: [number, string, string, number, string][] = [
      [1, "demo-tasks", "a", 0, past],
      [2, "demo-tasks", "b", 5, past],
      [3, "demo-tasks", "c", 5, past],
      [4, "demo-tasks", "d", 9, future],
      [5, "demo-tasks", "e", 9, past],
      [6, "other-topic", "f", 9, past],
    ];
    for (const [id, topic, data, priority, availableAt] of rows) {
      const status = id === 5 ? "completed" : "pending";
      await db.execute(
        "INSERT INTO tina4_queue (id, topic, data, status, priority, available_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [id, topic, data, status, priority, availableAt, past]
      );
    }

    const params = ["demo-tasks", ts];

    // ── data invariant: the bound must NOT change which row is claimed ─────────
    const claimed = await db.fetchOne<{ id: number; data: string; priority: number }>(
      CLAIM_NEXT_PENDING_SQL,
      params
    );
    assert(
      "claim returns the highest-priority, oldest pending row",
      claimed?.id === 2 && claimed?.data === "b" && claimed?.priority === 5,
      `got ${JSON.stringify(claimed)} — expected id 2 (priority 5, oldest of the tie)`
    );
    assert(
      "claim excludes future, completed and other-topic rows",
      claimed?.id !== 4 && claimed?.id !== 5 && claimed?.id !== 6 && claimed != null,
      `claimed id ${claimed?.id} slipped past the WHERE filter`
    );

    // ── work bound: the engine yields exactly one row, not the whole backlog ──
    // fetchAll runs the SQL VERBATIM (no cap applied), so its row count is what
    // the engine actually produced. The bounded query yields 1; the old
    // unbounded shape yields the whole 3-row pending backlog for this topic.
    const boundedRows = await db.fetchAll(CLAIM_NEXT_PENDING_SQL, params);
    const unboundedRows = await db.fetchAll(UNBOUNDED_SQL, params);
    assert(
      "the bounded query materialises exactly one row",
      boundedRows.length === 1,
      `bounded query returned ${boundedRows.length} rows`
    );
    assert(
      "the unbounded shape materialises the whole pending backlog",
      unboundedRows.length === 3,
      `expected 3 pending claimable rows for the topic, got ${unboundedRows.length}`
    );
  } finally {
    await db.close?.();
    rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n${"=".repeat(60)}`);
  console.log(`  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`);
  console.log(`${"=".repeat(60)}\n`);
  exitOnceDrained(fail > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error("UNEXPECTED ERROR:", e);
  exitOnceDrained(1);
});
