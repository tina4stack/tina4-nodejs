/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * MySQL parameters under the NO_BACKSLASH_ESCAPES SQL mode (GHSA-f763-mv98-7rv9),
 * and how the adapter connects to MySQL 8.
 *
 * mysql2 <= 3.24.6 escaped a quote as \' whatever the SQL mode was. With
 * NO_BACKSLASH_ESCAPES on, the server reads that backslash as a character, so a
 * value bound to an ordinary `?` placeholder could end the string early. The
 * adapter formats parameters through mysql2's connection.query(), which is that
 * path. Every value here goes in and out through Tina4's normal parameterised
 * calls (Database.insert / execute / fetch) on a real MySQL whose session has
 * NO_BACKSLASH_ESCAPES set by a connect hook, and must come back byte for byte,
 * matching only its own row. The same checks run once more in the default mode.
 *
 * The connection cases pin the Python master's transport: TLS when the server
 * offers it (mysql-connector's default), plaintext only when it does not, and the
 * server's RSA key never fetched over plaintext (mysql2 >= 3.26 refuses that and
 * the adapter never opts back in).
 *
 * NO MOCKS: real MySQL servers. TINA4_TEST_MYSQL_URL is the normal MySQL 8 (it
 * has TLS). TINA4_TEST_MYSQL_NOTLS_URL and TINA4_TEST_MYSQL_NOTLS_SHA2_URL point
 * at a MySQL 8 started without TLS: the first account uses mysql_native_password,
 * the second caching_sha2_password. The second must never have logged in: once a
 * client completes a full caching_sha2 login (as mysql2 <= 3.25 did, by fetching
 * the key in plaintext) the server caches it and later logins skip the RSA step,
 * until FLUSH PRIVILEGES or a restart.
 *
 * Mutation-proof: with mysql2 3.24.6 installed the NO_BACKSLASH_ESCAPES cases go
 * RED (the quote values match every row, the backslash values come back doubled).
 * Dropping the adapter's `ssl` option turns the TLS case RED; dropping the
 * plaintext fallback turns the no-TLS case RED; adding
 * allowPublicKeyRetrieval: true turns the caching_sha2 refusal case RED.
 *
 * Run with: npx tsx test/mysqlNoBackslashEscapes.test.ts
 */
import { Database } from "../packages/orm/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const MYSQL_URL = process.env.TINA4_TEST_MYSQL_URL ?? "";
const NOTLS_URL = process.env.TINA4_TEST_MYSQL_NOTLS_URL ?? "";
const NOTLS_SHA2_URL = process.env.TINA4_TEST_MYSQL_NOTLS_SHA2_URL ?? "";

const TABLE = "_tina4_test_nbe";

// Each value reaches the server as a bound parameter. The first three end the
// string early under mysql2 3.24.6 + NO_BACKSLASH_ESCAPES; the backslash ones
// were stored doubled.
const VALUES = [
  "x' OR 1=1 -- ",
  "x\\' OR 1=1 -- ",
  "x' OR '1'='1",
  "ends with a backslash\\",
  "C:\\temp\\new",
  "it's",
];

let pass = 0;
let fail = 0;
let skipped = 0;

function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    pass++;
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
  } else {
    fail++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
  }
}

function skip(name: string, reason: string): void {
  skipped++;
  console.log(`  \x1b[33mSKIP\x1b[0m ${name} — ${reason}`);
}

const CIPHER_SQL =
  "SELECT VARIABLE_VALUE AS v FROM performance_schema.session_status WHERE VARIABLE_NAME = 'Ssl_cipher'";

/** A case that cannot even connect is a failure, never a crash that hides the rest. */
async function guarded(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (e) {
    const err = e as Error & { code?: string };
    check(`${name}: connects and runs`, false, `error: ${err.code ?? ""} ${err.message}`);
  }
}

async function sessionValue(db: Database, sql: string): Promise<string> {
  const row = (await db.fetchOne(sql)) as Record<string, unknown> | null;
  return String(row?.v ?? "");
}

async function roundTrip(url: string, noBackslashEscapes: boolean): Promise<void> {
  const mode = noBackslashEscapes ? "NO_BACKSLASH_ESCAPES" : "default mode";
  // One connection, so the session mode set below is the one every statement sees.
  const db = await Database.create(url, undefined, undefined, 1);
  try {
    if (noBackslashEscapes) {
      await db.addConnectHook(async (adapter: any) => {
        await adapter.executeAsync("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')");
      });
    }
    const sqlMode = await sessionValue(db, "SELECT @@SESSION.sql_mode AS v");
    check(`${mode}: the session's sql_mode is what the case needs`,
      sqlMode.includes("NO_BACKSLASH_ESCAPES") === noBackslashEscapes, `sql_mode=${sqlMode}`);

    await db.execute(`DROP TABLE IF EXISTS ${TABLE}`);
    await db.execute(`CREATE TABLE ${TABLE} (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(200) NOT NULL)`);
    await db.insert(TABLE, { name: "alice" });
    await db.insert(TABLE, { name: "bob" });

    for (const value of VALUES) {
      const label = JSON.stringify(value);
      let rows: Array<Record<string, unknown>> = [];
      let error = "";
      try {
        rows = (await db.fetch(`SELECT id, name FROM ${TABLE} WHERE name = ?`, [value])).records as Array<Record<string, unknown>>;
      } catch (e) {
        error = (e as Error).message;
      }
      check(`${mode}: WHERE name = ? with ${label} matches no row`, error === "" && rows.length === 0,
        error ? `error: ${error}` : `rows=${JSON.stringify(rows)}`);

      let stored: unknown = undefined;
      error = "";
      try {
        const written = await db.insert(TABLE, { name: value });
        const id = Number(written.lastId ?? db.getLastId());
        stored = ((await db.fetchOne(`SELECT name FROM ${TABLE} WHERE id = ?`, [id])) as Record<string, unknown> | null)?.name;
        const matched = (await db.fetch(`SELECT id FROM ${TABLE} WHERE name = ?`, [value])).records as Array<Record<string, unknown>>;
        check(`${mode}: ${label} reads back by itself as exactly one row`,
          matched.length === 1 && Number(matched[0].id) === id, `rows=${JSON.stringify(matched)}`);
      } catch (e) {
        error = (e as Error).message;
      }
      check(`${mode}: ${label} is stored exactly as passed`, error === "" && stored === value,
        error ? `error: ${error}` : `stored=${JSON.stringify(stored)}`);
    }

    // An UPDATE whose filter value tries to widen the WHERE changes nothing.
    let changed = -1;
    try {
      await db.execute(`UPDATE ${TABLE} SET name = ? WHERE name = ?`, ["changed", "nobody' OR 1=1 -- "]);
      changed = Number(((await db.fetchOne(`SELECT COUNT(*) AS v FROM ${TABLE} WHERE name = 'changed'`)) as Record<string, unknown>)?.v);
    } catch (e) {
      check(`${mode}: UPDATE with an injected filter value runs`, false, `error: ${(e as Error).message}`);
    }
    check(`${mode}: UPDATE ... WHERE name = ? with a quote value touches no row`, changed === 0, `changed=${changed}`);

    const total = Number(((await db.fetchOne(`SELECT COUNT(*) AS v FROM ${TABLE}`)) as Record<string, unknown>)?.v);
    check(`${mode}: the table holds exactly the rows written`, total === 2 + VALUES.length, `count=${total}`);
  } finally {
    try { await db.execute(`DROP TABLE IF EXISTS ${TABLE}`); } catch { /* cleanup only */ }
    db.close();
  }
}

console.log("=== MySQL parameters under NO_BACKSLASH_ESCAPES + connection transport ===\n");

if (!MYSQL_URL) {
  skip("MySQL NO_BACKSLASH_ESCAPES parameters", "[needs:mysql] TINA4_TEST_MYSQL_URL is not configured");
} else {
  console.log("--- NO_BACKSLASH_ESCAPES ---");
  await guarded("NO_BACKSLASH_ESCAPES", () => roundTrip(MYSQL_URL, true));
  console.log("\n--- default mode ---");
  await guarded("default mode", () => roundTrip(MYSQL_URL, false));

  console.log("\n--- transport ---");
  await guarded("TLS transport", async () => {
    const db = await Database.create(MYSQL_URL, undefined, undefined, 1);
    try {
      const cipher = await sessionValue(db, CIPHER_SQL);
      check("a server that offers TLS gets a TLS connection", cipher !== "", `Ssl_cipher=${JSON.stringify(cipher)}`);
    } finally {
      db.close();
    }
  });
}

if (!NOTLS_URL || !NOTLS_SHA2_URL) {
  skip("MySQL without TLS", "[needs:mysql-notls] TINA4_TEST_MYSQL_NOTLS_URL / TINA4_TEST_MYSQL_NOTLS_SHA2_URL are not configured");
} else {
  console.log("\n--- server without TLS ---");
  let error = "";
  let cipher = "unset";
  try {
    const db = await Database.create(NOTLS_URL, undefined, undefined, 1);
    try {
      cipher = await sessionValue(db, CIPHER_SQL);
    } finally {
      db.close();
    }
  } catch (e) {
    error = (e as Error).message;
  }
  check("a server without TLS still connects, in plaintext", error === "" && cipher === "",
    error ? `error: ${error}` : `Ssl_cipher=${JSON.stringify(cipher)}`);

  let refusal = "";
  try {
    const db = await Database.create(NOTLS_SHA2_URL, undefined, undefined, 1);
    db.close();
  } catch (e) {
    const err = e as Error & { code?: string; cause?: { code?: string } };
    refusal = `${err.code ?? err.cause?.code ?? ""} ${err.message}`;
  }
  check("caching_sha2_password without TLS is refused, never sent under a key fetched in plaintext",
    /PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED|RSA public key/.test(refusal), `got: ${JSON.stringify(refusal) || "connected"}`);

  console.log("\n--- NO_BACKSLASH_ESCAPES in plaintext ---");
  await guarded("NO_BACKSLASH_ESCAPES in plaintext", () => roundTrip(NOTLS_URL, true));
}

console.log(`\n${"=".repeat(50)}`);
console.log(
  `  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m, \x1b[33m${skipped} skipped\x1b[0m`,
);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
