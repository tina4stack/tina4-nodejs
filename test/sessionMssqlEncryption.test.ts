/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The "database" session store on SQL Server encrypts its connection, by the
 * same rule as the MSSQL adapter (packages/orm/src/adapters/mssqlTls.ts).
 *
 * The session handler's own tedious connection used to pass encrypt: false,
 * which tells SQL Server the client cannot encrypt, so the session store's
 * login and every session row crossed the network in clear text even after the
 * adapter was fixed. It now encrypts unless the URL says ?encrypt=false.
 *
 * NO MOCKS: a real SQL Server (TINA4_TEST_MSSQL_*). The handler writes and
 * reads a session through its own persistent connection; a separate adapter
 * connection then asks the server, through sys.dm_exec_connections, whether
 * the connections this process opened are encrypted.
 *
 * Mutation-proof: put encrypt: false back in the worker's tedious options
 * (packages/core/src/sessionHandlers/sqlClient.ts) and the default case goes
 * RED; drop the URL options from the target and the ?encrypt=false case goes RED.
 *
 * Run with: npx tsx test/sessionMssqlEncryption.test.ts
 */
import { DatabaseSessionHandler } from "../packages/core/src/sessionHandlers/databaseHandler.js";
import { createAdapterFromUrl } from "../packages/orm/src/index.ts";
import { mssqlTlsDefaults, mssqlTlsFromOptions } from "../packages/orm/src/adapters/mssqlTls.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const HOST = process.env.TINA4_TEST_MSSQL_HOST ?? "127.0.0.1";
const PORT = process.env.TINA4_TEST_MSSQL_PORT ?? "1433";
const USER = process.env.TINA4_TEST_MSSQL_USERNAME ?? "sa";
const PASS = process.env.TINA4_TEST_MSSQL_PASSWORD ?? "TinaSQL123!Secure";
const DB = process.env.TINA4_TEST_MSSQL_DB ?? "tina4_test";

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

/** encrypt_option of every connection this process holds, except the asker's own. */
async function encryptionOfOurConnections(): Promise<string[]> {
  const asker: any = await createAdapterFromUrl(
    `mssql://${encodeURIComponent(USER)}:${encodeURIComponent(PASS)}@${HOST}:${PORT}/${DB}`,
  );
  try {
    const rows = (await asker.queryAsync(
      "SELECT c.encrypt_option AS v FROM sys.dm_exec_connections c "
        + "JOIN sys.dm_exec_sessions s ON s.session_id = c.session_id "
        + "WHERE s.host_process_id = ? AND c.session_id <> @@SPID",
      [process.pid],
    )) as Array<{ v: string }>;
    return rows.map((row) => String(row.v));
  } finally {
    await asker.closeAsync?.();
    asker.close?.();
  }
}

/**
 * Open the session store against `query`, write and read one session, and report
 * the encrypt_option of the connection(s) that store opened (those that were not
 * there before it).
 */
async function sessionStoreEncryption(query: string): Promise<{ roundTrip: boolean; encryption: string[] }> {
  const before = await encryptionOfOurConnections();
  const saved = process.env.TINA4_DATABASE_URL;
  process.env.TINA4_DATABASE_URL =
    `mssql://${encodeURIComponent(USER)}:${encodeURIComponent(PASS)}@${HOST}:${PORT}/${DB}${query}`;
  try {
    const handler = new DatabaseSessionHandler();
    const id = `mssql-tls-${process.pid}-${Date.now()}`;
    handler.write(id, { who: "mssql" } as any, 300);
    const back = handler.read(id) as Record<string, unknown> | null;
    const after = await encryptionOfOurConnections();
    handler.destroy(id);
    const encryption = [...after];
    for (const v of before) encryption.splice(encryption.indexOf(v), 1);
    return { roundTrip: back?.who === "mssql", encryption };
  } finally {
    if (saved === undefined) delete process.env.TINA4_DATABASE_URL;
    else process.env.TINA4_DATABASE_URL = saved;
  }
}

console.log("=== Session store on SQL Server: encrypted connection ===\n");

// The rule the session store now shares with the adapter (no server needed).
const shared = mssqlTlsDefaults("db.example", mssqlTlsFromOptions({}));
check("the shared rule encrypts by default", shared.encrypt === true, JSON.stringify(shared));
check("the shared rule honours ?encrypt=false",
  mssqlTlsDefaults("db.example", mssqlTlsFromOptions({ encrypt: "false" })).encrypt === false);

if (!process.env.TINA4_TEST_MSSQL_URL) {
  skipped++;
  console.log("  \x1b[33mSKIP\x1b[0m [needs:mssql] TINA4_TEST_MSSQL_URL is not configured");
} else {
  try {
    const byDefault = await sessionStoreEncryption("");
    check("the session store round-trips a session on SQL Server", byDefault.roundTrip);
    check("with no option the session store's connection is encrypted",
      byDefault.encryption.length === 1 && byDefault.encryption[0] === "TRUE",
      `encrypt_option=${JSON.stringify(byDefault.encryption)}`);
  } catch (e) {
    check("the session store connects to SQL Server", false, `error: ${(e as Error).message}`);
  }
  try {
    const off = await sessionStoreEncryption("?encrypt=false");
    check("?encrypt=false round-trips a session too", off.roundTrip);
    check("?encrypt=false turns the session store's encryption off, as on the adapter",
      off.encryption.length === 1 && off.encryption[0] === "FALSE",
      `encrypt_option=${JSON.stringify(off.encryption)}`);
  } catch (e) {
    check("?encrypt=false connects to SQL Server", false, `error: ${(e as Error).message}`);
  }
}

console.log(`\n${"=".repeat(50)}`);
console.log(
  `  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m, \x1b[33m${skipped} skipped\x1b[0m`,
);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
