/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Database URL query options - ADR-0113, shared contract
 * tina4-documentation/plan/v3/fixtures/database_url_options_contract.json.
 *
 * A database URL's query string is connection options: parsed once, handed to
 * the driver or refused before connecting, never part of the database name and
 * never dropped (tina4-nodejs#229: `mssql://.../sales?encrypt=true` connected to
 * a database called `sales?encrypt=true`, and `postgres://...?sslmode=require`
 * connected in plain text).
 *
 * Pure cases need no service. The live cases run against the REAL lab
 * PostgreSQL (TLS off), MySQL, SQL Server and Firebird - no mocks. An engine
 * that is not reachable is a tagged SKIP, which TINA4_REQUIRE_SERVICES turns
 * into a failure. Live checks print no detail: a value read back from, or an
 * error raised by, a connection built from the TINA4_TEST_* credentials is
 * never logged.
 */
import net from "node:net";
import process from "node:process";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { DatabaseUrl, createAdapterFromUrl, adapterQuery } from "../packages/orm/src/index.js";
import type { DatabaseAdapter } from "../packages/orm/src/index.js";
import { redactCredentials, stripCredentials } from "../packages/core/src/urlRedaction.js";
import { McpServer, registerDevTools } from "../packages/core/src/mcp.js";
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
    // A detail can carry a connection URL with its password (this file builds
    // them from the live coordinates): redact it, never drop it.
    console.log(`  \x1b[31mFAIL\x1b[0m ${name}${detail ? ` -- ${redactCredentials(detail)}` : ""}`);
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

const PG_HOST = process.env.TINA4_TEST_PG_HOST ?? "127.0.0.1";
const PG_PORT = parseInt(process.env.TINA4_TEST_PG_PORT ?? "55432", 10);
const PG_USER = process.env.TINA4_TEST_PG_USERNAME ?? "tina4";
const PG_PASS = process.env.TINA4_TEST_PG_PASSWORD ?? "tina4";
const PG_DB = process.env.TINA4_TEST_PG_DB ?? "tina4_node";

const MYSQL_HOST = process.env.TINA4_TEST_MYSQL_HOST ?? "127.0.0.1";
const MYSQL_PORT = parseInt(process.env.TINA4_TEST_MYSQL_PORT ?? "3306", 10);
const MYSQL_USER = process.env.TINA4_TEST_MYSQL_USERNAME ?? "tina4";
const MYSQL_PASS = process.env.TINA4_TEST_MYSQL_PASSWORD ?? "tina4";
const MYSQL_DB = process.env.TINA4_TEST_MYSQL_DB ?? "tina4_test";

const MSSQL_HOST = process.env.TINA4_TEST_MSSQL_HOST ?? "127.0.0.1";
const MSSQL_PORT = parseInt(process.env.TINA4_TEST_MSSQL_PORT ?? "1433", 10);
const MSSQL_USER = process.env.TINA4_TEST_MSSQL_USERNAME ?? "sa";
const MSSQL_PASS = process.env.TINA4_TEST_MSSQL_PASSWORD ?? "TinaSQL123!Secure";
const MSSQL_DB = process.env.TINA4_TEST_MSSQL_DB ?? "tina4_test";

const FIREBIRD_URL = process.env.TINA4_TEST_FIREBIRD_URL ?? "";

/** A value that must never appear in a refusal: option values can be secrets. */
const SENTINEL = "s3ntinel-Pa55";
/** Nothing listens here, so a refusal that is not ours shows up as ECONNREFUSED. */
const CLOSED = "127.0.0.1:9";

const enc = encodeURIComponent;
const pgUrl = (query: string) =>
  `postgres://${enc(PG_USER)}:${enc(PG_PASS)}@${PG_HOST}:${PG_PORT}/${PG_DB}?${query}`;
const mysqlUrl = (query: string) =>
  `mysql://${enc(MYSQL_USER)}:${enc(MYSQL_PASS)}@${MYSQL_HOST}:${MYSQL_PORT}/${MYSQL_DB}?${query}`;
const mssqlUrl = (query: string) =>
  `mssql://${enc(MSSQL_USER)}:${enc(MSSQL_PASS)}@${MSSQL_HOST}:${MSSQL_PORT}/${MSSQL_DB}?${query}`;

/** The refusal message, or "" when the URL connected (the adapter is closed). */
async function refusal(url: string): Promise<string> {
  try {
    const adapter = await createAdapterFromUrl(url);
    await closeQuietly(adapter);
    return "";
  } catch (e) {
    return (e as Error).message ?? String(e);
  }
}

async function closeQuietly(adapter: DatabaseAdapter): Promise<void> {
  try {
    await (adapter as { closeAsync?: () => Promise<void> }).closeAsync?.();
  } catch {
    // already gone
  }
  try {
    adapter.close();
  } catch {
    // already gone
  }
}

async function scalar(url: string, sql: string): Promise<string> {
  const adapter = await createAdapterFromUrl(url);
  try {
    const rows = await adapterQuery<Record<string, unknown>>(adapter, sql);
    const first = rows[0] ?? {};
    return String(Object.values(first)[0] ?? "").trim();
  } finally {
    await closeQuietly(adapter);
  }
}

const REPO = resolve(import.meta.dirname, "..");

/** Boot a real server with TINA4_DATABASE_URL set; everything it printed up to ready. */
async function bootLog(databaseUrl: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "tina4-redact-boot-"));
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  mkdirSync(join(root, "src/orm"), { recursive: true }); // so the server boots the ORM
  const serverUrl = pathToFileURL(join(REPO, "packages/core/src/index.ts")).href;
  writeFileSync(join(root, "server.ts"), `
import { startServer } from ${JSON.stringify(serverUrl)};
process.chdir(${JSON.stringify(root)});
await startServer({ port: Number(process.env.PORT), basePath: ${JSON.stringify(root)} });
console.log("TEST-SERVER-READY");
`);
  const env: Record<string, string | undefined> = {
    ...process.env, PORT: String(await freePort()), TINA4_DATABASE_URL: databaseUrl, TINA4_DEBUG: "false",
    TINA4_LOG_LEVEL: "DEBUG", TINA4_NO_BROWSER: "true", TINA4_NO_AI_PORT: "true", TINA4_OVERRIDE_CLIENT: "true",
  };
  if (Buffer.byteLength(env.TINA4_SECRET ?? "", "utf8") < 32) {
    env.TINA4_SECRET = "tina4-nodejs-test-suite-secret-0123456789abcdef";
  }
  const child = spawn(process.execPath, ["--import", "tsx", join(root, "server.ts")], {
    cwd: REPO, env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { out += c; });
  try {
    await new Promise<void>((ready) => {
      const timer = setTimeout(ready, 60000);
      const poll = setInterval(() => {
        if (out.includes("TEST-SERVER-READY")) { clearInterval(poll); clearTimeout(timer); ready(); }
      }, 50);
      child.on("exit", () => { clearInterval(poll); clearTimeout(timer); ready(); });
    });
  } finally {
    child.kill("SIGKILL");
    try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows may still hold it */ }
  }
  return out;
}

function skip(engine: string, why: string): void {
  console.log(`  \x1b[33mSKIP\x1b[0m [needs:${engine}] ${why}`);
}

async function run(): Promise<void> {
  // ── query-is-options-not-database ────────────────────────────────────────
  console.log("\nquery_string_never_reaches_the_database_name");
  const shapes: Array<[string, string, string]> = [
    ["mssql://user:secret@db.example:1433/sales?encrypt=true&readOnlyIntent=true", "mssql", "sales"],
    ["postgres://user:secret@db.example:5432/sales?sslmode=require", "postgres", "sales"],
    ["mysql://user:secret@db.example/sales?charset=utf8mb4", "mysql", "sales"],
    ["firebird://user:secret@db.example:3050//var/lib/sales.fdb?charset=NONE", "firebird", "/var/lib/sales.fdb"],
    ["sqlserver://user:secret@db.example/sales?encrypt=false#frag", "mssql", "sales"],
  ];
  for (const [url, engine, database] of shapes) {
    const parsed = new DatabaseUrl(url);
    check(`${engine}: database is '${database}'`, parsed.engine === engine && parsed.database === database,
      `${parsed.engine} ${JSON.stringify(parsed.database)}`);
    check(`${engine}: the query is options, not part of dsn()`, !parsed.dsn().includes("?"), parsed.dsn());
  }
  check("a `?` inside the password is not the query",
    new DatabaseUrl("mssql://user:pa%3Fss@db.example/sales?encrypt=false").password === "pa?ss");

  console.log("\nquery_options_are_percent_decoded_in_order");
  const decoded = new DatabaseUrl("postgres://u:p@h/db?application_name=a%20b+c&sslmode=disable&x&&y=1&y=2");
  check("keys in written order, values decoded once, `+` kept",
    JSON.stringify(decoded.options) ===
      JSON.stringify({ application_name: ["a b+c"], sslmode: ["disable"], x: [""], y: ["1", "2"] }),
    JSON.stringify(decoded.options));
  check("a URL without a query has no options", Object.keys(new DatabaseUrl("mysql://u:p@h/db").options).length === 0);
  let malformed = "";
  try {
    new DatabaseUrl(`postgres://u:p@h/db?k=%zz${SENTINEL}`);
  } catch (e) {
    malformed = (e as Error).message;
  }
  check("a malformed percent escape is refused, without echoing the URL",
    malformed === "DatabaseUrl: malformed percent-encoding in the query", malformed);

  // ── unknown-option-refused ───────────────────────────────────────────────
  console.log("\nunsupported_option_is_refused_without_echoing_its_value");
  const refusals: Array<[string, string]> = [
    [`mysql://u:p@${CLOSED}/db?bogus=${SENTINEL}`, "DatabaseUrl: unsupported option 'bogus' for mysql (supported: charset)"],
    [`mssql://u:p@${CLOSED}/db?readOnlyIntent=${SENTINEL}`,
      "DatabaseUrl: unsupported option 'readOnlyIntent' for mssql (supported: encrypt, trustServerCertificate)"],
    [`mssql://u:p@${CLOSED}/db?encrypt=${SENTINEL}`,
      "DatabaseUrl: invalid value for option 'encrypt' for mssql (expected: true, false)"],
    [`firebird://u:p@${CLOSED}//db.fdb?driver=${SENTINEL}`,
      "DatabaseUrl: unsupported option 'driver' for firebird (supported: charset)"],
    [`postgres://u:p@${CLOSED}/db?sslpassword=${SENTINEL}`,
      "DatabaseUrl: unsupported option 'sslpassword' for postgres (supported: sslmode, sslrootcert, application_name)"],
    [`postgres://u:p@${CLOSED}/db?sslmode=prefer`,
      "DatabaseUrl: invalid value for option 'sslmode' for postgres (expected: disable, require, verify-ca, verify-full)"],
  ];
  for (const [url, expected] of refusals) {
    const message = await refusal(url);
    check(`refused before connecting: ${expected}`, message === expected, message);
    check("  ...and the value is not echoed", !message.includes(SENTINEL), message);
  }

  console.log("\nrepeated_option_is_refused");
  for (const [url, key] of [
    [`mysql://u:p@${CLOSED}/db?charset=utf8mb4&charset=latin1`, "charset"],
    [`mssql://u:p@${CLOSED}/db?encrypt=false&encrypt=false`, "encrypt"],
    [`postgres://u:p@${CLOSED}/db?application_name=a&application_name=b`, "application_name"],
  ] as const) {
    const message = await refusal(url);
    check(`repeated '${key}' is refused`, message === `DatabaseUrl: option '${key}' is given more than once`, message);
  }

  // ── postgres-options-reach-the-server ────────────────────────────────────
  console.log("\npostgres_endpoint_keys_in_query_are_refused");
  for (const key of ["host", "hostaddr", "port", "dbname", "user", "password", "passfile", "service"]) {
    const message = await refusal(`postgres://u:p@${CLOSED}/db?${key}=${SENTINEL}`);
    check(`'${key}' in the query is refused`,
      message === `DatabaseUrl: option '${key}' is not allowed in the query for postgres (set it in the URL itself)`,
      message);
  }

  if (await tcpReachable(PG_HOST, PG_PORT)) {
    console.log("\npostgres_application_name_reaches_the_server");
    const marker = `tina4-adr0113-${process.pid}`;
    const seen = await scalar(pgUrl(`application_name=${enc(marker)}`), "SELECT current_setting('application_name') AS v");
    check("application_name is the session's application_name", seen === marker);

    console.log("\npostgres_sslmode_require_refuses_a_plaintext_server");
    const tls = await refusal(pgUrl("sslmode=require"));
    check("sslmode=require does not connect to a server without TLS", /SSL/i.test(tls));
    const plain = await scalar(pgUrl("sslmode=disable"), "SELECT 1 AS v");
    check("sslmode=disable connects", plain === "1");
  } else {
    skip("postgres", `no reachable PostgreSQL at ${PG_HOST}:${PG_PORT}`);
  }

  // ── mysql-charset-reaches-the-server ─────────────────────────────────────
  if (await tcpReachable(MYSQL_HOST, MYSQL_PORT)) {
    console.log("\nmysql_charset_option_sets_the_connection_charset");
    const latin1 = await scalar(mysqlUrl("charset=latin1"), "SELECT @@character_set_client AS v");
    check("charset=latin1 sets @@character_set_client", latin1 === "latin1");
    const utf8mb4 = await scalar(mysqlUrl("charset=utf8mb4"), "SELECT @@character_set_client AS v");
    check("charset=utf8mb4 sets @@character_set_client", utf8mb4 === "utf8mb4");
  } else {
    skip("mysql", `no reachable MySQL at ${MYSQL_HOST}:${MYSQL_PORT}`);
  }

  // ── mssql-encrypt-honoured-or-refused ────────────────────────────────────
  if (await tcpReachable(MSSQL_HOST, MSSQL_PORT)) {
    console.log("\nmssql_database_name_excludes_the_query");
    const dbName = await scalar(mssqlUrl("encrypt=false"), "SELECT DB_NAME() AS v");
    check("connected to the database named before the `?`", dbName === MSSQL_DB);

    console.log("\nmssql_encrypt_is_honoured_or_refused_never_ignored");
    // tedious can require TLS per connection, so here encrypt is honoured.
    // (The lab and CI servers present a self-signed certificate.)
    const encryptSql = "SELECT encrypt_option AS v FROM sys.dm_exec_connections WHERE session_id = @@SPID";
    const off = await scalar(mssqlUrl("encrypt=false"), encryptSql);
    check("encrypt=false: the session is not encrypted", off === "FALSE");
    const byDefault = await scalar(mssqlUrl(""), encryptSql);
    check("no option at all: the session is encrypted", byDefault === "TRUE", byDefault);
    // tedious (19.2.2) hands the server's address to tls.connect() as the TLS
    // servername. For an IP host Node 25 refuses that outright ("Setting the
    // TLS ServerName to an IP address is not permitted"), so with an IP
    // coordinate no encrypted MSSQL session can be opened on this Node - a
    // driver/runtime limit, not a Tina4 one. Detected from the real refusal,
    // never assumed; CI (Node 22) runs both cases.
    const ipServername = /Setting the TLS ServerName to an IP address is not permitted/;
    const probe = await refusal(mssqlUrl("encrypt=true&trustServerCertificate=true"));
    if (ipServername.test(probe)) {
      skip("tedious-ip-servername",
        `encrypt=true: the session is encrypted - tedious passes the IP host ${MSSQL_HOST} as the TLS servername and Node ${process.versions.node} refuses it`);
      skip("tedious-ip-servername",
        "encrypt=true with certificate verification refuses a self-signed server - same driver/runtime limit");
    } else {
      const on = await scalar(mssqlUrl("encrypt=true&trustServerCertificate=true"), encryptSql);
      check("encrypt=true: the session is encrypted", on === "TRUE");
      const verify = await refusal(mssqlUrl("encrypt=true&trustServerCertificate=false"));
      check("encrypt=true with certificate verification refuses a self-signed server",
        verify !== "" && /certificate|self[- ]signed/i.test(verify));
    }
  } else {
    skip("mssql", `no reachable SQL Server at ${MSSQL_HOST}:${MSSQL_PORT}`);
  }

  // ── firebird-unknown-option-refused ──────────────────────────────────────
  console.log("\nfirebird_unknown_option_is_refused");
  if (FIREBIRD_URL !== "") {
    const base = FIREBIRD_URL.split("?")[0];
    const charsetSql =
      "SELECT TRIM(c.RDB$CHARACTER_SET_NAME) AS v FROM MON$ATTACHMENTS a " +
      "JOIN RDB$CHARACTER_SETS c ON c.RDB$CHARACTER_SET_ID = a.MON$CHARACTER_SET_ID " +
      "WHERE a.MON$ATTACHMENT_ID = CURRENT_CONNECTION";
    // The factory used to hand the adapter a config object, which never read the
    // URL's ?charset=, so every factory connection ran as UTF8.
    const none = await scalar(`${base}?charset=NONE`, charsetSql);
    check("?charset=NONE reaches the attachment", none === "NONE");
    const utf8 = await scalar(`${base}?charset=UTF8`, charsetSql);
    check("?charset=UTF8 reaches the attachment", utf8 === "UTF8");
    const role = await refusal(`${base}?role=${SENTINEL}`);
    check("any other key is refused before connecting",
      role === "DatabaseUrl: unsupported option 'role' for firebird (supported: charset)");
  } else {
    skip("firebird", "TINA4_TEST_FIREBIRD_URL not set (needs a live Firebird)");
  }

  // ── secret-option-values-are-redacted ────────────────────────────────────
  console.log("\nsecret_valued_url_options_are_redacted_everywhere");
  const secretKeys = ["password", "pass", "pwd", "passwd", "sslpassword", "PGPASSWORD", "api_token", "client_secret"];
  const pgReachable = await tcpReachable(PG_HOST, PG_PORT);
  if (!pgReachable) skip("postgres", `no reachable PostgreSQL at ${PG_HOST}:${PG_PORT}`);
  const server = new McpServer("/redaction-check", "Redaction check");
  registerDevTools(server);
  const priorUrl = process.env.TINA4_DATABASE_URL;
  try {
    for (const key of secretKeys) {
      const shown = `postgres://u:p@${CLOSED}/db?${key}=${SENTINEL}&sslmode=require`;
      const views: Array<[string, string]> = [
        ["redactCredentials", redactCredentials(shown)],
        ["stripCredentials", stripCredentials(shown)],
        ["a keyword DSN", redactCredentials(`host=h ${key}=${SENTINEL} sslmode=require`)],
      ];
      // DatabaseUrl refuses every one of these keys for postgres, so its own
      // renderings are checked on a mysql URL, which parses before refusing.
      const parsed = new DatabaseUrl(`mysql://u:p@${CLOSED}/db?${key}=${SENTINEL}&charset=utf8mb4`);
      views.push(["toSafeString", parsed.toSafeString()], ["String()", String(parsed)],
        ["JSON.stringify", JSON.stringify(parsed)], ["util.inspect", inspect(parsed)]);
      for (const [where, text] of views) {
        check(`${key}: ${where} hides the value`, !text.includes(SENTINEL), text);
      }
      check(`${key}: redactCredentials keeps sslmode=require readable`, views[0][1].includes("sslmode=require"), views[0][1]);

      process.env.TINA4_DATABASE_URL = shown;
      const reply = await server.handleMessage({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "env_list", arguments: {} },
      });
      check(`${key}: the dev MCP env_list hides the value`, !reply.includes(SENTINEL));
      check(`${key}: the dev MCP env_list keeps sslmode=require readable`, reply.includes("sslmode=require"));

      if (pgReachable) {
        const message = await refusal(pgUrl(`${key}=${SENTINEL}&sslmode=disable`));
        check(`${key}: the connect error from the real PostgreSQL hides the value`,
          message !== "" && !message.includes(SENTINEL));
      }
    }
  } finally {
    if (priorUrl === undefined) delete process.env.TINA4_DATABASE_URL;
    else process.env.TINA4_DATABASE_URL = priorUrl;
  }

  // The boot log: a real server started with the URL. Node refuses the option,
  // so the boot prints "Database could not be reached (<target>)" - the line
  // that has to show the target without the secret value.
  if (pgReachable) {
    const out = await bootLog(pgUrl(`sslpassword=${SENTINEL}&sslmode=require`));
    const line = out.split("\n").find((l) => l.includes("Database could not be reached")) ?? "";
    check("boot log: the database line is printed", line !== "");
    check("boot log: the secret option value never appears", !out.includes(SENTINEL));
    check("boot log: sslmode=require stays readable", line.includes("sslmode=require"));
  }

  console.log(`\ndatabaseUrlOptionsContract: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

run().catch((e) => {
  // Never the error text: a live connection error can quote its URL.
  void e;
  console.error("databaseUrlOptionsContract crashed: service operation failed");
  exitOnceDrained(1);
});
