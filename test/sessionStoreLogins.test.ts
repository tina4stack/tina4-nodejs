/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * MongoDB session store: logins, refusals and the expired-record sweep.
 *
 * The same cases, with the same names, exist in all four frameworks:
 *
 * - a store with credentials (in TINA4_SESSION_MONGO_URI, or in
 *   TINA4_SESSION_MONGO_USERNAME / TINA4_SESSION_MONGO_PASSWORD) signs in
 *   through the official driver (the mongodb package), and a wrong password
 *   fails loudly;
 * - with credentials and no driver, every operation fails with an error that
 *   names the package, instead of talking to the server without logging in;
 * - the built-in client fails loudly when the server refuses a command (here a
 *   database name the server will not accept), instead of losing the session;
 * - the sweep removes expired records and leaves a record whose stamp is zero.
 *
 * No test doubles. The server is the real MongoDB the suite already uses
 * (TINA4_TEST_MONGO_URI). The login cases create a real user on it: a server
 * that does not enforce logins still checks the password of a client that
 * offers one. "Without the driver" is TINA4_MONGO_FORCE_RAW, which selects the
 * real built-in client against the real server, the same switch the
 * zero-dependency suites use.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { MongoClient } from "mongodb";
import { Session } from "../packages/core/src/index.ts";
import { MongoSessionHandler } from "../packages/core/src/sessionHandlers/mongoHandler.ts";
import { closeBridges } from "../packages/core/src/sessionHandlers/syncBridge.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = "") {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

console.log("=== Session store logins ===\n");

const MONGO_URI = process.env.TINA4_TEST_MONGO_URI ?? "mongodb://127.0.0.1:27017";
const authority = MONGO_URI.replace(/^mongodb:\/\//, "").split("/")[0].split("@").pop()!;
const [HOST, PORT = "27017"] = authority.split(":");
const ADDRESS = `${HOST}:${PORT}`;

function reachable(): boolean {
  try {
    execFileSync(process.execPath, ["-e",
      `const s=require("node:net").createConnection({host:${JSON.stringify(HOST)},port:${Number(PORT)}});
       s.on("connect",()=>{s.destroy();process.exit(0)});s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),2000);`],
    { stdio: "ignore", timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

if (!reachable()) {
  if (process.env.TINA4_REQUIRE_SERVICES) {
    console.log(`  \x1b[31mFAIL\x1b[0m TINA4_REQUIRE_SERVICES is set but MongoDB is unreachable at ${ADDRESS}`);
    process.exit(1);
  }
  console.log(`  \x1b[33mSKIP\x1b[0m [needs:mongo] MongoDB not reachable at ${ADDRESS}`);
  process.exit(0);
}

const SETTINGS = ["TINA4_SESSION_BACKEND", "TINA4_SESSION_MONGO_URI", "TINA4_SESSION_MONGO_URL", "TINA4_SESSION_MONGO_DB",
  "TINA4_SESSION_MONGO_COLLECTION", "TINA4_SESSION_MONGO_USERNAME", "TINA4_SESSION_MONGO_PASSWORD",
  "TINA4_SESSION_MONGO_HOST", "TINA4_SESSION_MONGO_PORT", "TINA4_SESSION_STRICT", "TINA4_SESSION_TTL", "TINA4_MONGO_FORCE_RAW"];
const saved = Object.fromEntries(SETTINGS.map((k) => [k, process.env[k]]));
function settings(values: Record<string, string>) {
  for (const k of SETTINGS) delete process.env[k];
  Object.assign(process.env, values);
}

const observer = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 5000 });
await observer.connect();
const drop: string[] = [];
const logins: { database: string; user: string }[] = [];

async function createLogin() {
  const database = "tina4_login_" + randomBytes(5).toString("hex");
  const user = "u" + randomBytes(5).toString("hex");
  const password = "p" + randomBytes(16).toString("hex");
  await observer.db(database).command({ createUser: user, pwd: password, roles: [{ role: "readWrite", db: database }] });
  drop.push(database);
  logins.push({ database, user });
  return { database, user, password };
}

function writeOneSession(): string {
  const session = new Session("mongodb");
  const id = session.start();
  session.set("user", "alice");
  session.save();
  return id;
}

function errorOf(fn: () => unknown): string {
  try { fn(); return ""; } catch (error) { return String((error as Error)?.message ?? error); }
}

try {
  // ── Credentials go through the driver ────────────────────────────────────
  {
    const login = await createLogin();
    settings({ TINA4_SESSION_MONGO_URI: `mongodb://${login.user}:${login.password}@${ADDRESS}/?authSource=${login.database}`,
      TINA4_SESSION_MONGO_DB: login.database, TINA4_SESSION_STRICT: "true" });
    const error = errorOf(() => writeOneSession());
    const doc = await observer.db(login.database).collection("sessions").findOne({});
    assert("mongo credentials in the uri sign in through the driver",
      error === "" && (doc?.data as any)?.user === "alice", JSON.stringify({ error, doc }));
  }
  {
    const login = await createLogin();
    settings({ TINA4_SESSION_MONGO_URI: `mongodb://${ADDRESS}/?authSource=${login.database}`,
      TINA4_SESSION_MONGO_USERNAME: login.user, TINA4_SESSION_MONGO_PASSWORD: login.password,
      TINA4_SESSION_MONGO_DB: login.database, TINA4_SESSION_STRICT: "true" });
    const error = errorOf(() => writeOneSession());
    const doc = await observer.db(login.database).collection("sessions").findOne({});
    assert("mongo username and password settings sign in through the driver",
      error === "" && (doc?.data as any)?.user === "alice", JSON.stringify({ error, doc }));
  }
  {
    const login = await createLogin();
    settings({ TINA4_SESSION_MONGO_URI: `mongodb://${ADDRESS}/?authSource=${login.database}`,
      TINA4_SESSION_MONGO_USERNAME: login.user, TINA4_SESSION_MONGO_PASSWORD: "not-" + login.password,
      TINA4_SESSION_MONGO_DB: login.database, TINA4_SESSION_STRICT: "true" });
    const error = errorOf(() => writeOneSession());
    assert("mongo wrong password fails loudly", /auth/i.test(error), JSON.stringify({ error }));
  }
  {
    const login = await createLogin();
    settings({ TINA4_SESSION_MONGO_URI: `mongodb://${ADDRESS}/?authSource=${login.database}`,
      TINA4_SESSION_MONGO_USERNAME: login.user, TINA4_SESSION_MONGO_PASSWORD: login.password,
      TINA4_SESSION_MONGO_DB: login.database, TINA4_SESSION_STRICT: "true", TINA4_MONGO_FORCE_RAW: "1" });
    const error = errorOf(() => writeOneSession());
    const count = await observer.db(login.database).collection("sessions").countDocuments();
    assert("mongo credentials without the driver fail naming the package",
      error.includes("npm install mongodb") && count === 0, JSON.stringify({ error, count }));
  }

  // ── The built-in client ──────────────────────────────────────────────────
  {
    // A space is not allowed in a database name: the server answers ok: 0.
    settings({ TINA4_SESSION_MONGO_URI: MONGO_URI, TINA4_SESSION_MONGO_DB: "tina4 refused",
      TINA4_SESSION_STRICT: "true", TINA4_MONGO_FORCE_RAW: "1" });
    const error = errorOf(() => writeOneSession());
    assert("mongo built-in client fails loudly when the server refuses a command",
      error.includes("Invalid namespace"), JSON.stringify({ error }));
  }
  {
    const database = "tina4_builtin_" + randomBytes(5).toString("hex");
    drop.push(database);
    settings({ TINA4_SESSION_MONGO_URI: MONGO_URI, TINA4_SESSION_MONGO_DB: database,
      TINA4_SESSION_STRICT: "true", TINA4_MONGO_FORCE_RAW: "1" });
    let error = "";
    let readBack: unknown = null;
    try {
      const id = writeOneSession();
      const again = new Session("mongodb");
      again.start(id);
      readBack = again.get("user");
    } catch (e) { error = String((e as Error).message); }
    assert("mongo built-in client still round trips without credentials",
      error === "" && readBack === "alice", JSON.stringify({ error, readBack }));
  }
  for (const raw of ["", "1"]) {
    const database = "tina4_sweep_" + randomBytes(5).toString("hex");
    drop.push(database);
    const sessions = observer.db(database).collection<{ _id: string; data: object; expires_at: number }>("sessions");
    const now = Date.now() / 1000;
    await sessions.insertMany([
      { _id: "expired-1", data: {}, expires_at: now - 60 },
      { _id: "expired-2", data: {}, expires_at: now - 60 },
      { _id: "never-expires", data: {}, expires_at: 0 },
      { _id: "still-live", data: {}, expires_at: now + 3600 },
    ]);
    settings({ TINA4_SESSION_MONGO_URI: MONGO_URI, TINA4_SESSION_MONGO_DB: database, TINA4_SESSION_STRICT: "true",
      ...(raw ? { TINA4_MONGO_FORCE_RAW: raw } : {}) });
    new Session("mongodb").gc();
    const left = (await sessions.find({}).sort({ _id: 1 }).toArray()).map((d) => d._id);
    assert(`mongo sweep removes expired records and keeps a zero stamp (${raw ? "built-in client" : "driver"})`,
      JSON.stringify(left) === JSON.stringify(["never-expires", "still-live"]), JSON.stringify(left));
  }
  {
    // The handler on its own reports how many it removed.
    const database = "tina4_sweep_" + randomBytes(5).toString("hex");
    drop.push(database);
    await observer.db(database).collection("sessions").insertOne({ _id: "expired" as never, data: {}, expires_at: Date.now() / 1000 - 60 });
    settings({ TINA4_MONGO_FORCE_RAW: "1" });
    const removed = new MongoSessionHandler({ uri: MONGO_URI, database }).gc(0);
    assert("mongo sweep reports the records it removed", removed === 1, JSON.stringify({ removed }));
  }
} finally {
  for (const login of logins) await observer.db(login.database).command({ dropUser: login.user }).catch(() => undefined);
  for (const database of drop) await observer.db(database).dropDatabase().catch(() => undefined);
  await observer.close();
  closeBridges();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

console.log(`\n  ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
