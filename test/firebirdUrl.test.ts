/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Firebird URL parsing + TINA4_DATABASE_FIREBIRD_PATH override tests.
 *
 * The Firebird URL is the awkward one in the stack — every other engine
 * (PostgreSQL, MySQL, MSSQL) has a server-side database name where you can
 * write `pg://host:port/dbname` and the path component is just a name.
 * Firebird wants either an absolute file path on the server, a Windows
 * drive-letter path, or an alias. The classic URI form needs a double
 * slash to keep the absolute path through URL parsing, which is unintuitive.
 *
 * This suite verifies the framework accepts five equivalent forms and also
 * honours TINA4_DATABASE_FIREBIRD_PATH as an explicit override (useful for
 * Windows backslash paths and ops setups that keep config split across layers).
 *
 * Run with: npx tsx test/firebirdUrl.test.ts
 */
import { normalizeFirebirdDbIdentifier, FirebirdAdapter } from "../packages/orm/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
let skipped = 0;

function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
    pass++;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`);
    fail++;
  }
}

function skip(name: string, reason: string): void {
  console.log(`  \x1b[33mSKIP\x1b[0m ${name} — ${reason}`);
  skipped++;
}

console.log("=== Firebird URL Tests ===\n");

// ── normalizeFirebirdDbIdentifier ────────────────────────────────────────

console.log("--- normalizeFirebirdDbIdentifier ---");

assert(
  "classic double-slash absolute path",
  // firebird://host:port//abs/path/db.fdb -> URL pathname = //abs/path/db.fdb
  normalizeFirebirdDbIdentifier("//firebird/data/app.fdb") === "/firebird/data/app.fdb",
);

assert(
  "single-slash absolute path",
  // firebird://host:port/abs/path/db.fdb -> URL pathname = /abs/path/db.fdb
  normalizeFirebirdDbIdentifier("/firebird/data/app.fdb") === "/firebird/data/app.fdb",
);

assert(
  "windows drive letter with leading slash",
  // firebird://host:port/C:/Data/db.fdb -> URL pathname = /C:/Data/db.fdb
  normalizeFirebirdDbIdentifier("/C:/Data/app.fdb") === "C:/Data/app.fdb",
);

assert(
  "windows drive letter url-encoded",
  // firebird://host:port/C%3A/Data/db.fdb -> URL pathname = /C%3A/Data/db.fdb
  normalizeFirebirdDbIdentifier("/C%3A/Data/app.fdb") === "C:/Data/app.fdb",
);

assert(
  "alias single token",
  // firebird://host:port/employee -> URL pathname = /employee
  normalizeFirebirdDbIdentifier("/employee") === "employee",
);

assert(
  "relative path with slash promoted to absolute",
  // If a user writes a path-like value without a leading slash, treat it as
  // an absolute path (Firebird has no notion of relative paths anyway).
  // Prepend a slash so the driver sees an absolute path and errors clearly
  // if it doesn't exist.
  normalizeFirebirdDbIdentifier("data/app.fdb") === "/data/app.fdb",
);

assert(
  "url-encoded unicode in path",
  // Path with URL-encoded non-ASCII char — decoded correctly.
  normalizeFirebirdDbIdentifier("/data/d%C3%A9j%C3%A0.fdb") === "/data/déjà.fdb",
);

assert(
  "lowercase drive letter",
  // Lowercase drive letters must work the same as uppercase.
  normalizeFirebirdDbIdentifier("/c:/data/app.fdb") === "c:/data/app.fdb",
);

// ── End-to-end against a live Firebird ─────────────────────────────────────

console.log("\n--- Live Firebird connectivity ---");

// Where the live Firebird is: TINA4_TEST_FIREBIRD_URL, the variable every other
// Firebird suite here (and the Python, PHP and Ruby suites) reads, so one export
// points them all at the same server.
//
// This block used to fall back to localhost:53050 when the variable was unset,
// and then gate itself on a TCP probe of that port and a driver probe that
// turned any wire error into a skip. Nothing publishes 53050 (Firebird listens
// on 3050; the lab maps it to 24105), so the gate never opened and the three
// cases skipped on every machine, including the CI job that HAD a Firebird. Now
// there is one condition: unset is a tagged skip naming the variable, and set
// means the cases run. A server that does not answer, or a driver that is
// missing, fails them, because the run promised a Firebird.
interface LiveTarget { host: string; port: number; path: string; user: string; password: string }

function liveFirebirdTarget(raw: string): LiveTarget {
  const parsed = new URL(raw);
  let path = decodeURIComponent(parsed.pathname ?? "");
  // `@host:port//abs/path` is the absolute-path spelling; collapse the doubled
  // leading slash so this is a plain absolute path again. The cases below re-add
  // it for the double-slash form and keep one slash for the single-slash form.
  if (path.startsWith("//")) path = path.slice(1);
  return {
    host: parsed.hostname || "localhost",
    port: parsed.port ? Number(parsed.port) : 3050,
    path,
    user: decodeURIComponent(parsed.username || "SYSDBA"),
    password: decodeURIComponent(parsed.password || "masterkey"),
  };
}

async function attemptConnect(
  url: string,
  envOverride: string | undefined,
): Promise<{ ok: boolean; err?: string; value?: unknown }> {
  const previous = process.env.TINA4_DATABASE_FIREBIRD_PATH;
  if (envOverride === undefined) {
    delete process.env.TINA4_DATABASE_FIREBIRD_PATH;
  } else {
    process.env.TINA4_DATABASE_FIREBIRD_PATH = envOverride;
  }
  const adapter = new FirebirdAdapter(url);
  try {
    await adapter.connect();
    const row = await adapter.fetchOneAsync<Record<string, unknown>>("SELECT 1 AS X FROM rdb$database");
    const value = row ? row["X"] ?? row["x"] : undefined;
    adapter.close();
    return { ok: true, value };
  } catch (e) {
    try { adapter.close(); } catch { /* ignore */ }
    return { ok: false, err: (e as Error).message };
  } finally {
    if (previous === undefined) {
      delete process.env.TINA4_DATABASE_FIREBIRD_PATH;
    } else {
      process.env.TINA4_DATABASE_FIREBIRD_PATH = previous;
    }
  }
}

const LIVE_CASES = [
  "connect via single-slash URL form",
  "connect via double-slash URL form",
  "env override wins over wrong URL path",
];

const rawFirebirdUrl = (process.env.TINA4_TEST_FIREBIRD_URL ?? "").trim();
if (!rawFirebirdUrl) {
  for (const name of LIVE_CASES) {
    skip(name, "[needs:firebird] TINA4_TEST_FIREBIRD_URL not set (needs a live Firebird)");
  }
} else {
  const t = liveFirebirdTarget(rawFirebirdUrl);
  const auth = `${encodeURIComponent(t.user)}:${encodeURIComponent(t.password)}`;

  // Single-slash form: "firebird://user:pass@host:port/var/lib/.../test.fdb".
  // The normalizer promotes the relative-looking path to absolute.
  const single = await attemptConnect(`firebird://${auth}@${t.host}:${t.port}${t.path}`, undefined);
  assert(LIVE_CASES[0], single.ok && Number(single.value) === 1,
    single.err ?? `value=${String(single.value)}`);

  // Double-slash form: "firebird://user:pass@host:port//var/lib/.../test.fdb".
  // URL splitting leaves "//var/lib/...", which the normalizer collapses back.
  const dbl = await attemptConnect(`firebird://${auth}@${t.host}:${t.port}/${t.path}`, undefined);
  assert(LIVE_CASES[1], dbl.ok && Number(dbl.value) === 1,
    dbl.err ?? `value=${String(dbl.value)}`);

  // A deliberately wrong URL path with TINA4_DATABASE_FIREBIRD_PATH pointing
  // at the real database: the override must win.
  const overridden = await attemptConnect(
    `firebird://${auth}@${t.host}:${t.port}/this/path/does/not/exist.fdb`, t.path);
  assert(LIVE_CASES[2], overridden.ok && Number(overridden.value) === 1,
    overridden.err ?? `value=${String(overridden.value)}`);

  // The negative: the same wrong path WITHOUT the override must not connect,
  // or the override case above would pass even if the override were ignored.
  const wrong = await attemptConnect(
    `firebird://${auth}@${t.host}:${t.port}/this/path/does/not/exist.fdb`, undefined);
  assert("a wrong URL path without the override does not connect", !wrong.ok,
    `(connected with value=${String(wrong.value)})`);
}

// Summary
console.log(`\n${"=".repeat(50)}`);
console.log(
  `  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m, \x1b[33m${skipped} skipped\x1b[0m`,
);
console.log(`${"=".repeat(50)}\n`);

exitOnceDrained(fail > 0 ? 1 : 0);
