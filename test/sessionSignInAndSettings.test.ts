/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Session id at sign-in, the cookie name setting and the session id rule.
 *
 * The same cases, with the same names, exist in all four frameworks:
 *
 * - the documented sign-in calls regenerate(): the id the browser had before
 *   signing in no longer opens the signed-in session, and the new one does;
 * - a TINA4_SESSION_NAME that is not an HTTP token (ADR-0068) is ignored: the
 *   error is logged once and the cookie is named tina4_session, so the session
 *   still resumes;
 * - a session id that ends in a line break is not a well-formed id (ADR-0021).
 *
 * No test doubles: requests go through TestClient (the real dispatch), the store
 * is real files, the log is the real file sink, and settings are real
 * environment variables, set here and restored afterwards.
 */

import { get, post, TestClient, Session, Log, isValidSessionId, sessionCookieName } from "../packages/core/src/index.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = "") {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

console.log("=== Session sign-in and settings ===\n");

const SETTINGS = ["TINA4_SESSION_PATH", "TINA4_SESSION_NAME", "TINA4_SESSION_BACKEND", "TINA4_SESSION_TTL"];
const saved = Object.fromEntries(SETTINGS.map((k) => [k, process.env[k]]));
const root = mkdtempSync(join(tmpdir(), "tina4-sign-in-settings-"));
const logDir = join(root, "logs");
for (const k of SETTINGS) delete process.env[k];
process.env.TINA4_SESSION_PATH = join(root, "sessions");
Log.configure({ logDir, output: "file", level: "error" });

get("/sign-in-settings/touch", async (req: any, res: any) => {
  req.session.set("seen", (req.session.get("seen") ?? 0) + 1);
  return res.json({ seen: req.session.get("seen") });
});
post("/sign-in-settings/sign-in", async (req: any, res: any) => {
  // The documented sign-in: after the credentials check, a new id first, then the identity.
  req.session.regenerate();
  req.session.set("user_id", 42);
  req.session.set("logged_in", true);
  return res.json({ ok: true });
}).noAuth();
get("/sign-in-settings/profile", async (req: any, res: any) => res.json({ user_id: req.session.get("user_id") ?? null }));

const client = new TestClient();
const sessionId = (r: any, name = "tina4_session"): string | null => {
  const line = (r.getHeaderList("set-cookie") as string[]).find((c) => c.startsWith(name + "="));
  return line ? line.split(";")[0].slice(name.length + 1) : null;
};
const body = (r: any) => { try { return JSON.parse(r.body); } catch { return r.body; } };
const loggedCount = (needle: string): number => {
  const file = join(logDir, "tina4.log");
  return existsSync(file) ? readFileSync(file, "utf8").split(needle).length - 1 : 0;
};

try {
  // ── Sign-in ────────────────────────────────────────────────────────────
  {
    const before = sessionId(await client.get("/sign-in-settings/touch"));
    const signedIn = await client.post("/sign-in-settings/sign-in", { json: {}, headers: { Cookie: `tina4_session=${before}` } });
    const after = sessionId(signedIn);
    const old = body(await client.get("/sign-in-settings/profile", { headers: { Cookie: `tina4_session=${before}` } }));
    const fresh = after ? body(await client.get("/sign-in-settings/profile", { headers: { Cookie: `tina4_session=${after}` } })) : null;
    assert("sign in replaces the session id the browser had before",
      Boolean(before) && Boolean(after) && after !== before && old.user_id === null && fresh?.user_id === 42,
      JSON.stringify({ before, after, old, fresh }));
  }

  // ── Cookie name ────────────────────────────────────────────────────────
  for (const name of ["bad=name", "a;b", "a b", "a\nb", "naïve"]) {
    process.env.TINA4_SESSION_NAME = name;
    const logged = loggedCount("Cookie name must be a valid HTTP token");
    const first = await client.get("/sign-in-settings/touch");
    const id = sessionId(first);
    const again = id ? body(await client.get("/sign-in-settings/touch", { headers: { Cookie: `tina4_session=${id}` } })) : null;
    assert(`a cookie name that is not a token falls back to the default (${JSON.stringify(name)})`,
      Boolean(id) && again?.seen === 2 && sessionCookieName() === "tina4_session"
        && loggedCount("Cookie name must be a valid HTTP token") - logged === 1,
      JSON.stringify({ cookies: first.getHeaderList("set-cookie"), again, logged: loggedCount("Cookie name must be a valid HTTP token") - logged }));
  }

  {
    process.env.TINA4_SESSION_NAME = "app_sid";
    const id = sessionId(await client.get("/sign-in-settings/touch"), "app_sid");
    const again = id ? body(await client.get("/sign-in-settings/touch", { headers: { Cookie: `app_sid=${id}` } })) : null;
    assert("a cookie name that is a token is used", Boolean(id) && again?.seen === 2, JSON.stringify({ id, again }));
  }

  process.env.TINA4_SESSION_NAME = "";
  assert("a blank cookie name means the default", sessionCookieName() === "tina4_session");
  delete process.env.TINA4_SESSION_NAME;

  // ── Session id rule ────────────────────────────────────────────────────
  assert("a session id ending in a line break is not well formed",
    isValidSessionId("abcdefgh") && !isValidSessionId("abcdefgh\n") && !isValidSessionId("abcdefgh\r\n"));

  {
    const stored = new Session("file");
    const id = stored.start();
    stored.set("user", "alice");
    stored.save();
    const other = new Session("file");
    const got = other.start(id + "\n");
    assert("a stored session is not resumed by its id with a line break added",
      got !== id + "\n" && (other.get("user") ?? null) === null, JSON.stringify({ got }));
  }
} finally {
  Log.reset();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n  ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
