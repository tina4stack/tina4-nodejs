/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Session cookie and store rules, through the real dispatch pipeline.
 *
 * The same cases, with the same names, exist in all four frameworks:
 *
 *  - the cookie's Secure flag follows X-Forwarded-Proto only when the header
 *    comes from a proxy listed in TINA4_TRUSTED_PROXIES; TINA4_SESSION_SECURE=true
 *    forces it on for a TLS proxy that is not listed;
 *  - TINA4_SESSION_TTL=0 means never expires on both sides: the record keeps no
 *    deadline and the cookie carries no Max-Age, so the browser keeps it until
 *    it closes; a value that is not a whole number of zero or more is replaced
 *    by the default 3600;
 *  - ending a session sends a cookie that tells the browser to drop it;
 *  - every response for a stored session sends the cookie again, so the
 *    browser's copy slides with the stored deadline;
 *  - when the store fails to answer the read, the cookie's id is kept (not
 *    rotated) but nothing is written under it and no cookie of any kind is sent
 *    for that request;
 *  - the file store is swept whichever of its two names selected it;
 *  - two processes saving one session at the same instant never leave the
 *    record unreadable, and a request starting meanwhile always finds it.
 *
 * No mocks: TestClient runs the real pipeline (its peer is 127.0.0.1), the
 * stores are real files, and the races run in real child processes. The one
 * handler written here is a FileSessionHandler whose read can be made to fail,
 * set through the documented Session.setHandler() extension point.
 *
 * Run with: npx tsx test/sessionHandling.test.ts
 */
import { defaultRouter, get, TestClient, Session, FileSessionHandler } from "../packages/core/src/index.ts";
import type { Tina4Request, Tina4Response } from "../packages/core/src/index.ts";
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, existsSync, renameSync, mkdirSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { TSX_CLI } from "./_portableSpawn.ts";
import { sessionTtl } from "../packages/core/src/session.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = "") {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

console.log("=== Session handling ===\n");

const ENV_NAMES = [
  "TINA4_SESSION_PATH", "TINA4_TRUSTED_PROXIES", "TINA4_SESSION_SECURE", "TINA4_SESSION_SAMESITE",
  "TINA4_SESSION_TTL", "TINA4_SESSION_BACKEND", "TINA4_SESSION_NAME", "TINA4_SESSION_STRICT",
];
const savedEnv = Object.fromEntries(ENV_NAMES.map((k) => [k, process.env[k]]));
const root = mkdtempSync(join(tmpdir(), "tina4-session-handling-"));
let store = "";

/** A fresh, empty session store and none of the session settings. */
function reset(env: Record<string, string> = {}) {
  for (const k of ENV_NAMES) delete process.env[k];
  store = mkdtempSync(join(root, "store-"));
  process.env.TINA4_SESSION_PATH = store;
  Object.assign(process.env, env);
}

const client = new TestClient();
/** Run by /session-handling/outage-write after its set(): the store answering again. */
const RECOVER: Array<() => void> = [];

async function send(path: string, headers: Record<string, string> = {}) {
  const r = await client.get(path, { headers });
  let body: unknown = r.body;
  try { body = JSON.parse(r.body); } catch { /* text */ }
  return { cookies: r.getHeaderList("set-cookie"), body };
}

const sessionCookie = (cookies: string[]) => cookies.find((c) => c.startsWith("tina4_session=")) ?? null;
const attrs = (line: string) => line.split(";").slice(1).map((a) => a.trim());
const pair = (line: string) => line.split(";")[0];

const recordPath = (sid: string) => join(store, `${createHash("sha256").update(sid).digest("hex")}.json`);

class ReadFailsStore extends FileSessionHandler {
  static failing = false;
  read(sessionId: string) {
    if (ReadFailsStore.failing) throw new Error("store did not answer");
    return super.read(sessionId);
  }
}

function storeSession(): Session {
  const s = new Session("file");
  s.setHandler(new ReadFailsStore(store));
  return s;
}

/** Run a child script and resolve with its stdout. */
function child(script: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [TSX_CLI, script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (c) => { out += c; });
    p.stderr.on("data", (c) => { err += c; });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`child exited ${code}: ${err}`))));
  });
}

async function main() {
  defaultRouter.clear();
  get("/session-handling/touch", async (req: Tina4Request, res: Tina4Response) => {
    const s = (req as any).session;
    s.set("seen", ((s.get("seen") as number) ?? 0) + 1);
    return res.json({ seen: s.get("seen") });
  });
  get("/session-handling/read", async (req: Tina4Request, res: Tina4Response) => {
    return res.json({ seen: (req as any).session.get("seen") ?? null });
  });
  get("/session-handling/logout", async (req: Tina4Request, res: Tina4Response) => {
    (req as any).session.destroy();
    return res.json({ logged_out: true });
  });
  get("/session-handling/outage-write", async (req: Tina4Request, res: Tina4Response) => {
    (req as any).session.set("theme", "dark");
    for (const recover of RECOVER) recover();
    return res.json({ id: (req as any).session.getSessionId() });
  });
  get("/session-handling/outage-logout", async (req: Tina4Request, res: Tina4Response) => {
    const kept = (req as any).session.getSessionId();
    (req as any).session.destroy();
    return res.json({ id: kept });
  });
  get("/session-handling/ended-elsewhere", async (req: Tina4Request, res: Tina4Response) => {
    // Another request logs this session out while this one is in flight.
    const other = new Session();
    other.start((req as any).session.getSessionId());
    other.destroy();
    (req as any).session.set("late", 1);
    return res.json({ ok: true });
  });
  get("/session-handling/fresh-logout", async (req: Tina4Request, res: Tina4Response) => {
    (req as any).session.set("x", 1);
    (req as any).session.destroy();
    return res.json({ ok: true });
  });

  // ── Secure flag and forwarded headers ──────────────────────────────────
  reset();
  let line = sessionCookie((await send("/session-handling/touch", { "x-forwarded-proto": "https" })).cookies);
  assert("forwarded proto from an unlisted peer does not make the cookie secure",
    line !== null && !attrs(line).includes("Secure"), String(line));

  reset({ TINA4_TRUSTED_PROXIES: "127.0.0.1" });
  line = sessionCookie((await send("/session-handling/touch", { "x-forwarded-proto": "https" })).cookies);
  assert("forwarded proto from a listed proxy makes the cookie secure",
    line !== null && attrs(line).includes("Secure"), String(line));

  reset({ TINA4_SESSION_SECURE: "true" });
  line = sessionCookie((await send("/session-handling/touch", { "x-forwarded-proto": "https" })).cookies);
  assert("session secure setting forces secure behind an unlisted proxy",
    line !== null && attrs(line).includes("Secure"), String(line));

  // ── TINA4_SESSION_TTL values ───────────────────────────────────────────
  reset({ TINA4_SESSION_TTL: "0" });
  {
    line = sessionCookie((await send("/session-handling/touch")).cookies);
    const lifetime = line ? attrs(line).filter((a) => /^(max-age|expires)/i.test(a)) : ["no cookie"];
    const stored = readdirSync(store).map((f) => JSON.parse(readFileSync(join(store, f), "utf-8"))._expires);
    const again = line ? (await send("/session-handling/read", { cookie: pair(line) })).body : null;
    assert("ttl zero keeps the record and sends a cookie the browser keeps",
      lifetime.length === 0 && JSON.stringify(stored) === "[0]" && JSON.stringify(again) === '{"seen":1}',
      JSON.stringify({ line, stored, again }));
  }

  for (const value of ["-1", "abc", "1e3", "12.5", " "]) {
    reset({ TINA4_SESSION_TTL: value });
    assert(`sessionTtl() reads ${JSON.stringify(value)} as 3600`, sessionTtl() === 3600, String(sessionTtl()));
    const first = await send("/session-handling/touch");
    line = sessionCookie(first.cookies);
    const again = line ? (await send("/session-handling/read", { cookie: pair(line) })).body : null;
    assert(`ttl that is not a whole number uses the default (${JSON.stringify(value)})`,
      line !== null && attrs(line).includes("Max-Age=3600") && JSON.stringify(again) === '{"seen":1}',
      JSON.stringify({ line, again }));
  }

  // ── Ending a session ───────────────────────────────────────────────────
  reset();
  {
    line = sessionCookie((await send("/session-handling/touch")).cookies)!;
    const logout = await send("/session-handling/logout", { cookie: pair(line) });
    const cleared = sessionCookie(logout.cookies);
    assert("destroy sends a cookie that ends the session in the browser",
      cleared !== null && pair(cleared) === "tina4_session=" && attrs(cleared).includes("Max-Age=0"),
      JSON.stringify(logout.cookies));
    assert("destroy of a session the browser never held sends no cookie",
      sessionCookie((await send("/session-handling/fresh-logout")).cookies) === null);
    const other = sessionCookie((await send("/session-handling/touch")).cookies)!;
    const ended = await send("/session-handling/ended-elsewhere", { cookie: pair(other) });
    assert("a session ended by another request is forgotten with no cookie",
      ended.cookies.length === 0 && !existsSync(recordPath(pair(other).split("=")[1])),
      JSON.stringify(ended.cookies));
  }

  // ── Sliding expiry ─────────────────────────────────────────────────────
  reset();
  {
    line = sessionCookie((await send("/session-handling/touch")).cookies)!;
    const again = sessionCookie((await send("/session-handling/read", { cookie: pair(line) })).cookies);
    assert("every response for a stored session sends the cookie again",
      again !== null && pair(again) === pair(line) && attrs(again).includes("Max-Age=3600"), String(again));
  }

  // ── A store whose read fails ───────────────────────────────────────────
  reset();
  {
    const chosen = "ClientChosenSessionId0001";
    ReadFailsStore.failing = true;
    const s = storeSession();
    const got = s.start(chosen);
    const unconfirmed = s.isUnconfirmed();
    s.set("user", "alice");
    ReadFailsStore.failing = false;           // the store answers again
    const saved = s.save();
    const later = storeSession();
    const laterId = later.start(chosen);
    assert("a failed read keeps the cookie id and writes nothing under it",
      got === chosen && unconfirmed && saved === false && !s.isStored()
        && !existsSync(recordPath(chosen)) && laterId !== chosen,
      JSON.stringify({ got, unconfirmed, saved, laterId }));
  }
  reset();
  {
    const real = storeSession();
    const sid = real.start();
    real.set("user", "alice");
    ReadFailsStore.failing = true;
    const blip = storeSession();
    const blipId = blip.start(sid);
    blip.set("theme", "dark");
    ReadFailsStore.failing = false;
    const saved = blip.save();
    const after = storeSession();
    const afterId = after.start(sid);
    // The browser's cookie is unchanged: no Set-Cookie for this session.
    assert("a failed read leaves the user's real session untouched",
      blipId === sid && saved === false && !blip.isStored() && blip.isUnconfirmed()
        && afterId === sid && JSON.stringify(after.all()) === '{"user":"alice"}',
      JSON.stringify({ blipId, saved, all: after.all() }));
  }

  // Through the real pipeline, with a real failing read: a directory where the
  // record's file should be. Removing it mid-request is the store answering.
  const block = (sid: string): (() => void) => {
    const path = recordPath(sid);
    const aside = `${path}.aside`;
    if (existsSync(path)) renameSync(path, aside);
    mkdirSync(path, { recursive: true });
    return () => {
      if (existsSync(path) && statSync(path).isDirectory()) rmSync(path, { recursive: true, force: true });
      if (existsSync(aside)) renameSync(aside, path);
    };
  };
  const firstSid = async () =>
    pair(sessionCookie((await send("/session-handling/touch")).cookies)!).split("=")[1];

  for (const write of ["fails", "works"]) {
    reset();
    {
      const sid = await firstSid();
      const restore = block(sid);
      if (write === "works") RECOVER.push(restore);
      let reply;
      try {
        reply = await send("/session-handling/outage-write", { cookie: `tina4_session=${sid}` });
      } finally {
        RECOVER.length = 0;
        restore();
      }
      const record = JSON.parse(readFileSync(recordPath(sid), "utf-8"))._data;
      assert(`a failed read request neither saves nor sends a cookie (write ${write})`,
        JSON.stringify(reply.body) === JSON.stringify({ id: sid }) && reply.cookies.length === 0
          && record.seen === 1 && record.theme === undefined,
        JSON.stringify({ body: reply.body, cookies: reply.cookies, record }));
    }
    reset();
    {
      const chosen = "ClientChosenSessionId0001";
      const restore = block(chosen);
      if (write === "works") RECOVER.push(restore);
      let reply;
      try {
        reply = await send("/session-handling/outage-write", { cookie: `tina4_session=${chosen}` });
      } finally {
        RECOVER.length = 0;
        restore();
      }
      assert(`a failed read request stores nothing under a client chosen id (write ${write})`,
        reply.cookies.length === 0 && !existsSync(recordPath(chosen)), JSON.stringify(reply.cookies));
    }
  }
  reset();
  {
    const sid = await firstSid();
    const restore = block(sid);
    let reply;
    try {
      reply = await send("/session-handling/outage-logout", { cookie: `tina4_session=${sid}` });
    } finally {
      restore();
    }
    assert("a logout during a failed read sends no cookie",
      JSON.stringify(reply.body) === JSON.stringify({ id: sid }) && reply.cookies.length === 0,
      JSON.stringify(reply.cookies));
  }

  // ── The file store's two names ─────────────────────────────────────────
  for (const name of ["file", "filesystem"]) {
    reset({ TINA4_SESSION_BACKEND: name, TINA4_SESSION_TTL: "1" });
    for (let n = 0; n < 5; n++) {
      const s = new Session();
      s.start();
      s.set("n", n);
    }
    const before = readdirSync(store).length;
    await new Promise((r) => setTimeout(r, 2200));
    new Session().gc();
    assert(`expired file records are swept whichever name selected the store (${name})`,
      before === 5 && readdirSync(store).length === 0, `${before} -> ${readdirSync(store).length}`);
  }

  // ── Two processes saving one session at the same instant ──────────────
  reset();
  {
    const rounds = 60;
    const start = Date.now() + 4000;
    const plan = [];
    for (let i = 0; i < rounds; i++) {
      const s = new Session();
      const sid = s.start();
      s.set("base", 1);
      plan.push({ sid, at: start + i * 40 });
    }
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan));
    const script = join(root, "race-child.ts");
    const sessionModule = join(import.meta.dirname, "..", "packages", "core", "src", "session.ts").replace(/\\/g, "/");
    writeFileSync(script, `
import { Session } from ${JSON.stringify("file:///" + sessionModule.replace(/^\//, ""))};
import { readFileSync } from "node:fs";
const [dir, planFile, role] = process.argv.slice(2);
process.env.TINA4_SESSION_PATH = dir;
const out = [];
for (const round of JSON.parse(readFileSync(planFile, "utf-8"))) {
  const s = new Session("file");
  const resumed = s.start(round.sid) === round.sid;
  if (role === "reader") {
    let missing = 0;
    while (Date.now() < round.at + 30) { if (new Session("file").start(round.sid) !== round.sid) missing++; }
    out.push({ resumed: resumed && missing === 0, ended: false });
    continue;
  }
  while (Date.now() < round.at) { /* wait for the shared instant */ }
  s.set(role, role === "cart" ? Array(2000).fill("book") : "dark");
  out.push({ resumed, ended: s.getSessionId() === null });
}
process.stdout.write(JSON.stringify(out));
`);
    const reports = (await Promise.all(["cart", "theme", "reader"].map((role) => child(script, [store, planFile, role]))))
      .map((o) => JSON.parse(o) as Array<{ resumed: boolean; ended: boolean }>);
    const outcomes: Record<string, number> = {};
    let lost = 0;
    plan.forEach((round, i) => {
      let keys = "<unreadable>";
      try {
        const rec = JSON.parse(readFileSync(recordPath(round.sid), "utf-8"))._data;
        keys = Object.keys(rec).filter((k) => !k.startsWith("_")).sort().join(",");
      } catch { /* unreadable */ }
      outcomes[keys] = (outcomes[keys] ?? 0) + 1;
      for (const r of reports) if (r[i].ended || !r[i].resumed) lost++;
    });
    console.log(`  two-process saves, keys kept per round: ${JSON.stringify(outcomes)}; requests that found the session gone: ${lost}`);
    const whole = Object.entries(outcomes).filter(([k]) => k.startsWith("base")).reduce((n, [, c]) => n + c, 0);
    assert("two saves of one session at the same instant never lose the whole session",
      whole === rounds && lost === 0, JSON.stringify(outcomes));
  }
}

try {
  await main();
} finally {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
