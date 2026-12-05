/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The CSRF check and the route gate must agree on who sent a write, and a role
 * or permission guard must hold whatever else the route is marked with.
 * Run with: npx tsx test/csrfAndRouteGuards.test.ts
 *
 * Every request goes through the real TestClient pipeline, with the CSRF
 * middleware attached the way TINA4_CSRF=true attaches it at boot.
 */
import { defaultRouter, get, post, getToken, TestClient, MiddlewareRunner, attachCsrfFromEnv } from "../packages/core/src/index.ts";
import type { Tina4Request, Tina4Response } from "../packages/core/src/index.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { generate } from "../packages/swagger/src/generator.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = "") {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

console.log("=== CSRF and route guards ===\n");

const API_KEY = "K".repeat(40);
const tmpDir = mkdtempSync(join(tmpdir(), "tina4-csrf-guards-"));
const ENV_KEYS = ["TINA4_CSRF", "TINA4_SECRET", "TINA4_API_KEY", "TINA4_SESSION_PATH"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.TINA4_CSRF = "true";
process.env.TINA4_SECRET = "csrf-and-guards-secret-0123456789abcdef";
process.env.TINA4_API_KEY = API_KEY;
process.env.TINA4_SESSION_PATH = join(tmpDir, "sessions");

const ran = async (_req: Tina4Request, res: Tina4Response) => res.json({ ran: true });

async function main() {
  defaultRouter.clear();
  const savedMiddleware = MiddlewareRunner.getGlobal();
  MiddlewareRunner.reset();
  assert("TINA4_CSRF=true attaches the check", attachCsrfFromEnv() === true);

  get("/login", async (req: Tina4Request, res: Tina4Response) => {
    (req as any).session.set("token", getToken({ sub: "victim" }));
    return res.json({ ok: true });
  });
  post("/transfer", async (req: Tina4Request, res: Tina4Response) => res.json({ done_as: req.user ?? null }));
  post("/public-write", ran).noAuth();

  post("/purge-a", ran).role("admin").noAuth();
  post("/purge-b", ran).noAuth().role("admin");
  post("/purge-p", ran).can("orders.delete").noAuth();
  get("/report-a", ran).role("admin").noAuth();

  const client = new TestClient();
  const victimCookie = async (): Promise<Record<string, string>> => {
    const res = await client.get("/login");
    return { cookie: res.getHeaderList("set-cookie")[0]!.split(";", 1)[0]! };
  };

  try {
    // ── The CSRF check reads the Bearer header the way the gate does ──
    const other = getToken({ sub: "someone-else" });
    for (const [label, header] of [
      ["trailing space", `Bearer ${other} `],
      ["two spaces after the scheme", `Bearer  ${other}`],
      ["trailing tab", `Bearer ${other}\t`],
    ] as const) {
      const cookie = await victimCookie();
      const res = await client.post("/transfer", { json: { amount: 100 }, headers: { ...cookie, authorization: header } });
      assert(`another user's token (${label}) does not skip the form token check`, res.status === 403, `got ${res.status} ${res.body}`);
      assert(`another user's token (${label}) never acts as the session's user`, !res.body.includes("victim"), res.body);
    }
    {
      const token = getToken({ sub: "api-client" });
      const res = await client.post("/transfer", { json: {}, headers: { authorization: `Bearer ${token}` } });
      assert("a well-formed Bearer token still skips the form token check", res.status === 200, `got ${res.status} ${res.body}`);
    }
    {
      const res = await client.post("/transfer", { json: {}, headers: await victimCookie() });
      assert("a session cookie alone still needs a form token", res.status === 403, `got ${res.status}`);
    }

    // The scheme name is case-insensitive (RFC 9110 s11.1): the CSRF check
    // reads it with the same helper as the route gate.
    for (const scheme of ["bearer", "BEARER", "BeArEr"]) {
      const token = getToken({ sub: "api-client" });
      const res = await client.post("/transfer", { json: {}, headers: { authorization: `${scheme} ${token}` } });
      assert(`the scheme written ${scheme} skips the form token check`, res.status === 200, `got ${res.status} ${res.body}`);
      const key = await client.post("/public-write", { json: {}, headers: { authorization: `${scheme} ${API_KEY}` } });
      assert(`the API key after ${scheme} skips the form token check`, key.status === 200, `got ${key.status} ${key.body}`);
    }
    {
      const res = await client.post("/public-write", { json: {}, headers: { ...(await victimCookie()), authorization: `bearer ${other} ` } });
      assert("a padded value after a lower-case scheme does not skip the form token check", res.status === 403, `got ${res.status}`);
    }

    // ── A write authenticated by the API key is not a browser form ──
    {
      const res = await client.post("/public-write", { json: {}, headers: { authorization: `Bearer ${API_KEY}` } });
      assert("the API key skips the form token check", res.status === 200, `got ${res.status} ${res.body}`);
      const wrong = await client.post("/public-write", { json: {}, headers: { authorization: `Bearer ${"X".repeat(40)}` } });
      assert("a wrong API key does not skip the form token check", wrong.status === 403, `got ${wrong.status}`);
    }

    // ── A role or permission guard survives a public marker, either order ──
    process.env.TINA4_CSRF = "false"; // only the route gate decides here
    for (const [method, path] of [["post", "/purge-a"], ["post", "/purge-b"], ["post", "/purge-p"], ["get", "/report-a"]] as const) {
      const res = method === "get" ? await client.get(path) : await client.post(path, { json: {} });
      assert(`an anonymous ${method.toUpperCase()} ${path} is refused`, res.status === 401, `got ${res.status} ${res.body}`);
    }
    const admin = getToken({ sub: "a", roles: ["admin"] });
    const user = getToken({ sub: "u", roles: ["user"] });
    for (const path of ["/purge-a", "/purge-b"]) {
      const ok = await client.post(path, { json: {}, headers: { authorization: `Bearer ${admin}` } });
      const no = await client.post(path, { json: {}, headers: { authorization: `Bearer ${user}` } });
      assert(`${path} admits the right role`, ok.status === 200, `got ${ok.status}`);
      assert(`${path} refuses the wrong role`, no.status === 403, `got ${no.status}`);
    }

    // ── The route list says what the gate does ──
    {
      const listed = new Map(defaultRouter.listRoutes().map((r) => [`${r.method} ${r.path}`, r]));
      for (const key of ["POST /purge-a", "POST /purge-b", "POST /purge-p", "GET /report-a"]) {
        assert(`the route list marks ${key} as guarded`, listed.get(key)?.guarded === true, JSON.stringify(listed.get(key)));
      }
      assert("the route list does not mark an unguarded route as guarded", listed.get("POST /public-write")?.guarded === false);
    }

    // ── The Swagger document says what the gate does ──
    {
      const spec = generate(defaultRouter.getRoutes(), []) as any;
      for (const [path, method] of [["/purge-a", "post"], ["/purge-b", "post"], ["/purge-p", "post"], ["/report-a", "get"]]) {
        const op = spec.paths?.[path]?.[method];
        assert(`Swagger documents ${method.toUpperCase()} ${path} as needing a token`,
          Array.isArray(op?.security) && op.security.length > 0 && op.responses?.["401"] !== undefined,
          JSON.stringify(op?.security));
      }
      const open = spec.paths?.["/public-write"]?.post;
      assert("Swagger keeps an unguarded noAuth route public", !open?.security || open.security.length === 0,
        JSON.stringify(open?.security));
    }

    // ── The sample settings file states the default the code uses ──
    {
      const example = readFileSync(join(import.meta.dirname, "..", "example", ".env.example"), "utf-8");
      const lines = example.split(/\r?\n/).filter((l) => l.includes("TINA4_CSRF="));
      assert("the sample settings file has one TINA4_CSRF line", lines.length === 1, JSON.stringify(lines));
      assert("the sample settings file says CSRF is off by default",
        (lines[0] ?? "").startsWith("# TINA4_CSRF=false") && (lines[0] ?? "").includes("off by default"), lines[0]);
      delete process.env.TINA4_CSRF;
      MiddlewareRunner.reset();
      assert("TINA4_CSRF unset leaves the check off", attachCsrfFromEnv() === false);
    }
  } finally {
    defaultRouter.clear();
    MiddlewareRunner.reset();
    for (const m of savedMiddleware) MiddlewareRunner.use(m);
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) exitOnceDrained(1);
}

main();
