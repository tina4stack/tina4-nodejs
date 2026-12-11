/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A form token rendered during a request is bound to that request's session.
 * Run with: npx tsx test/csrfFormTokenSessionBinding.test.ts
 *
 * The CSRF check compares a token's session_id with the session of the write
 * that carries it, but it can only do so when the token HAS a session_id. The
 * rendered token never had one: form_token() read a module-level id that no
 * dispatch path set, so a token rendered for one browser was accepted on a
 * write carrying any other browser's session cookie. These tests render the
 * token through the real TestClient pipeline, in one browser, and post it in
 * another.
 */
import { defaultRouter, get, post, getToken, startServer, TestClient, MiddlewareRunner, CsrfMiddleware, responseCache, clearCache } from "../packages/core/src/index.ts";
import type { Tina4Request, Tina4Response } from "../packages/core/src/index.ts";
import { Frond, setFormTokenSessionProvider } from "../packages/frond/src/engine.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { freePort } from "./freePort.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = "") {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

console.log("=== CSRF form token session binding ===\n");

const tmpDir = mkdtempSync(join(tmpdir(), "tina4-csrf-binding-"));
const saved = {
  csrf: process.env.TINA4_CSRF, secret: process.env.TINA4_SECRET, path: process.env.TINA4_SESSION_PATH,
};
process.env.TINA4_CSRF = "true";
process.env.TINA4_SECRET = "test-csrf-secret-0123456789abcdef";
process.env.TINA4_SESSION_PATH = join(tmpDir, "sessions");

const render = () => new Frond().renderString("{{ form_token_value() }}").toString().trim();

function claims(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
}

/**
 * Run `fn` with the session layer unavailable: an unknown TINA4_SESSION_BACKEND
 * is refused when the request's Session is built, and the request degrades to
 * no session at all (ADR-0021), exactly as a real backend outage does.
 */
async function withoutSessions<T>(fn: () => Promise<T>): Promise<T> {
  const before = process.env.TINA4_SESSION_BACKEND;
  process.env.TINA4_SESSION_BACKEND = "unavailable-backend";
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.TINA4_SESSION_BACKEND;
    else process.env.TINA4_SESSION_BACKEND = before;
  }
}

/** One cookie jar, sent with every request through the real dispatcher. */
class Browser {
  readonly cookies = new Map<string, string>();
  private readonly client = new TestClient();

  private headers(): Record<string, string> {
    if (this.cookies.size === 0) return {};
    return { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ") };
  }

  private keep<T extends { getHeaderList(name: string): string[] }>(response: T): T {
    for (const value of response.getHeaderList("set-cookie")) {
      const [pair] = value.split(";", 1);
      const at = pair!.indexOf("=");
      this.cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return response;
  }

  async get(path: string) {
    return this.keep(await this.client.get(path, { headers: this.headers() }));
  }

  async post(path: string, token: string) {
    return this.keep(await this.client.post(path, { json: { formToken: token }, headers: this.headers() }));
  }

  async token(path = "/form"): Promise<string> {
    return (await this.get(path)).body.trim();
  }
}

async function main() {
  defaultRouter.clear();
  const savedMiddleware = MiddlewareRunner.getGlobal();
  MiddlewareRunner.reset();
  MiddlewareRunner.use(CsrfMiddleware);

  get("/login", async (req: Tina4Request, res: Tina4Response) => {
    (req as any).session.set("token", getToken({ user: "victim" }));
    return res.json({ logged_in: true });
  });
  get("/form", async (req: Tina4Request, res: Tina4Response) => {
    (req as any).session.set("seen", true);
    return res.html(render());
  });
  get("/fresh", async (_req: Tina4Request, res: Tina4Response) => res.html(render()));
  get("/cached", async (_req: Tina4Request, res: Tina4Response) => res.html(render()), [responseCache({ ttl: 60 })]);
  post("/save", async (_req: Tina4Request, res: Tina4Response) => res.json({ saved: true }));
  // A public form: open to anonymous visitors (no identity needed, so it is
  // reachable with no session at all) and still CSRF-gated (CSRF-DEC-03).
  post("/contact", async (_req: Tina4Request, res: Tina4Response) => res.json({ sent: true })).noAuth();

  try {
    {
      const attacker = new Browser();
      const victim = new Browser();
      const stolen = await attacker.token();
      await victim.get("/login");
      await victim.token();
      const status = (await victim.post("/save", stolen)).status;
      assert("a token rendered for one session is refused on another", status === 403, `got ${status}`);
    }
    {
      const victim = new Browser();
      await victim.get("/login");
      const own = await victim.token();
      const status = (await victim.post("/save", own)).status;
      assert("a token passes on the session that rendered it", status === 200, `got ${status}`);
    }
    {
      // Nothing stores a session on /fresh, so the token is bound to the signed
      // tina4_csrf cookie instead (ADR-0119): the visitor's own POST passes,
      // even after it signs in, and nobody else's does.
      const visitor = new Browser();
      const other = new Browser();
      const token = await visitor.token("/fresh");
      assert("a fresh page binds to the csrf cookie and stores no session",
        JSON.stringify([...visitor.cookies.keys()]) === JSON.stringify(["tina4_csrf"]),
        `cookies=${[...visitor.cookies.keys()]}`);
      await visitor.get("/login");
      await other.get("/login");
      const own = (await visitor.post("/save", token)).status;
      const foreign = (await other.post("/save", token)).status;
      assert("a fresh page's token passes for its visitor", own === 200, `got ${own}`);
      assert("a fresh page's token is refused on another session", foreign === 403, `got ${foreign}`);
    }
    {
      // A page whose token is bound to the visitor's CSRF cookie must not be
      // stored (ADR-0119 s6): every later visitor would be served the first
      // visitor's token.
      await clearCache();
      const first = new Browser();
      const second = new Browser();
      const firstToken = await first.token("/cached");
      const secondToken = await second.token("/cached");
      const statuses = [(await first.post("/save", firstToken)).status, (await second.post("/save", secondToken)).status];
      assert("a cached page does not replay one visitor's token to the next", !statuses.includes(403), `got ${statuses}`);
    }
    {
      await new Browser().get("/form");
      assert("a render outside a request is unbound", !("session_id" in claims(render())));
    }
    {
      // A bound token is only as good as the session it is checked against:
      // when the request's session cannot be resolved (the session layer is
      // down and the request degrades to no session), the binding must refuse
      // the write, not switch itself off.
      const victim = new Browser();
      await victim.get("/login");
      const own = await victim.token();
      const status = await withoutSessions(async () => (await victim.post("/contact", own)).status);
      assert("a bound token with no resolvable session is refused", status === 403, `got ${status}`);
    }
    {
      // A token rendered outside any request carries no binding. Frond binds
      // every token rendered in a request (to the session, or to the CSRF
      // cookie), so an unbound token on a request WITH a session is a replay.
      const unbound = render();
      const victim = new Browser();
      await victim.get("/login");
      const status = (await victim.post("/save", unbound)).status;
      assert("an unbound token is refused on a request that has a session", status === 403, `got ${status}`);
    }
    {
      // With no session at all (degraded) there is no session-borne
      // credential to forge, so an unbound token still passes there.
      const unbound = render();
      const status = await withoutSessions(async () => (await new Browser().post("/contact", unbound)).status);
      assert("an unbound token passes when the request has no session", status === 200, `got ${status}`);
    }
    {
      // TINA4_CSRF=false switches the whole check off, binding included.
      const attacker = new Browser();
      const victim = new Browser();
      const stolen = await attacker.token();
      await victim.get("/login");
      process.env.TINA4_CSRF = "false";
      let status: number;
      try {
        status = (await victim.post("/save", stolen)).status;
      } finally {
        process.env.TINA4_CSRF = "true";
      }
      assert("with CSRF disabled a token from another session is not checked", status === 200, `got ${status}`);
    }
    {
      // The live server registers the session source on its own path, apart
      // from the TestClient's: forget the TestClient's registration, then
      // drive a live server over a real socket.
      setFormTokenSessionProvider(() => "");
      const port = await freePort();
      const routesDir = join(tmpDir, "src", "routes");
      mkdirSync(routesDir, { recursive: true });
      const server = await startServer({ port, routesDir, modelsDir: join(tmpDir, "src", "models"),
        staticDir: join(tmpDir, "public") });
      try {
        const base = `http://127.0.0.1:${port}`;
        const jar = async (path: string, cookie = "") => {
          const res = await fetch(base + path, { headers: cookie ? { cookie } : {} });
          const set = res.headers.getSetCookie().map((c) => c.split(";", 1)[0]).join("; ");
          return { cookie: set || cookie, body: (await res.text()).trim() };
        };
        const stolen = (await jar("/form")).body;
        const victim = await jar("/login");
        const res = await fetch(base + "/save", { method: "POST",
          headers: { cookie: victim.cookie, "content-type": "application/json" },
          body: JSON.stringify({ formToken: stolen }) });
        assert("a live server refuses a token rendered for another session", res.status === 403, `got ${res.status}`);
      } finally {
        server.close();
      }
    }
  } finally {
    defaultRouter.clear();
    MiddlewareRunner.reset();
    for (const m of savedMiddleware) MiddlewareRunner.use(m);
    for (const [key, value] of [["TINA4_CSRF", saved.csrf], ["TINA4_SECRET", saved.secret], ["TINA4_SESSION_PATH", saved.path]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) exitOnceDrained(1);
}

main();
