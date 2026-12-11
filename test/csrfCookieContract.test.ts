/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The signed CSRF cookie - the runner for the ADR-0119 cases of csrf_contract.json.
 * Run with: npx tsx test/csrfCookieContract.test.ts
 *
 * test/fixtures/csrf_contract.json is a byte-identical copy of
 * tina4-documentation/plan/v3/fixtures/csrf_contract.json; the Python, PHP and
 * Ruby suites read the same file and carry the same case names.
 *
 * A visitor with no session gets a form token bound to the signed tina4_csrf
 * cookie, and nothing is stored in the session store. A visitor with a session
 * keeps the session binding. A page that carries a cookie-bound token is never
 * cached. Every case runs against a REAL startServer() on a loopback socket:
 * real HTTP, real cookies on real requests, the real response cache. The
 * signature and binding are checked with an independent HMAC (node:crypto),
 * never with the framework's own helper. NO TEST DOUBLES.
 */
import {
  CsrfMiddleware,
  MiddlewareRunner,
  defaultRouter,
  responseCache,
  startServer,
} from "../packages/core/src/index.ts";
import type { Tina4Request, Tina4Response } from "../packages/core/src/index.ts";
import { Frond } from "../packages/frond/src/engine.ts";
import { resetTrustedProxyCache } from "../packages/core/src/trustedProxy.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import { freePort } from "./freePort.ts";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let passed = 0;
let failed = 0;

function assert(label: string, condition: boolean, detail = "") {
  if (condition) {
    passed++;
    console.log(`  \x1b[32mPASS\x1b[0m ${label}`);
  } else {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${label} ${detail}`);
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(join(here, "fixtures", "csrf_contract.json"), "utf-8"));
const COOKIE = FIXTURE.csrf_cookie as {
  name: string;
  attributes: string[];
  binding_claim: string;
  cache_control: string;
  known_answer: { secret: string; value: string; cookie: string; binding: string };
};
const NAME = COOKIE.name;
const SECRET = "csrf-cookie-contract-secret-0123456789abcdef";

const ENV_KEYS = [
  "TINA4_CSRF", "TINA4_SECRET", "TINA4_SESSION_PATH", "TINA4_SESSION_BACKEND",
  "TINA4_TRUSTED_PROXIES", "TINA4_SESSION_SECURE", "TINA4_SESSION_SAMESITE", "TINA4_CACHE_BACKEND",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const tmpDir = mkdtempSync(join(tmpdir(), "tina4-csrf-cookie-"));
const sessionsDir = join(tmpDir, "sessions");

process.env.TINA4_CSRF = "true";
process.env.TINA4_SECRET = SECRET;
process.env.TINA4_SESSION_BACKEND = "file";
process.env.TINA4_SESSION_PATH = sessionsDir;
process.env.TINA4_TRUSTED_PROXIES = "127.0.0.1";
process.env.TINA4_CACHE_BACKEND = "memory";
delete process.env.TINA4_SESSION_SECURE;
delete process.env.TINA4_SESSION_SAMESITE;
resetTrustedProxyCache();

const mac = (secret: string, label: string, value: string) =>
  createHmac("sha256", secret).update(label + value).digest("base64url");
const signatureOf = (value: string) => mac(SECRET, "tina4-csrf-cookie|", value);
const bindingOf = (value: string) => mac(SECRET, "tina4-csrf-binding|", value);

function claims(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf-8"));
}

let base = "";

/** One cookie jar sent with every request over a real socket. */
class Browser {
  cookies = new Map<string, string>();
  setCookies: string[] = [];
  headers = new Headers();

  async request(method: string, path: string, body?: unknown, extra?: Record<string, string>) {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    if (this.cookies.size > 0) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    let payload: string | undefined;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      headers["content-type"] = "application/json";
    }
    const reply = await fetch(base + path, { method, headers, body: payload });
    const text = await reply.text();
    this.setCookies = reply.headers.getSetCookie();
    this.headers = reply.headers;
    for (const value of this.setCookies) {
      const [pair] = value.split(";");
      const at = pair.indexOf("=");
      this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return { status: reply.status, text };
  }

  async token(path = "/csrf-cookie/form", extra?: Record<string, string>): Promise<string> {
    const { status, text } = await this.request("GET", path, undefined, extra);
    if (status !== 200) throw new Error(`GET ${path} answered ${status}: ${text}`);
    const token = text.trim();
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error(`not a token: ${token}`);
    return token;
  }

  csrfSetCookie(): string | null {
    return this.setCookies.find((c) => c.startsWith(`${NAME}=`)) ?? null;
  }

  async post(token: string): Promise<number> {
    return (await this.request("POST", "/csrf-cookie/contact", { formToken: token })).status;
  }
}

const storedSessions = () => (existsSync(sessionsDir) ? readdirSync(sessionsDir).sort() : []);
const attributesOf = (setCookie: string | null) => (setCookie ?? "").split(";").slice(1).map((p) => p.trim());

async function check(label: string, fn: () => Promise<boolean | string>) {
  try {
    const outcome = await fn();
    assert(label, outcome === true, outcome === true ? "" : String(outcome));
  } catch (error) {
    assert(label, false, String((error as Error)?.message ?? error));
  }
}

async function main() {
  defaultRouter.clear();
  const savedMiddleware = MiddlewareRunner.getGlobal();
  MiddlewareRunner.reset();
  MiddlewareRunner.use(CsrfMiddleware);

  const render = (res: Tina4Response) => res.html(String(new Frond().renderString("{{ form_token_value() }}", {})));
  defaultRouter.get("/csrf-cookie/form", async (_req: Tina4Request, res: Tina4Response) => render(res));
  defaultRouter.get("/csrf-cookie/public-form", async (_req: Tina4Request, res: Tina4Response) => {
    res.header("Cache-Control", "public, max-age=600");
    return render(res);
  });
  defaultRouter.get("/csrf-cookie/login", async (req: Tina4Request, res: Tina4Response) => {
    (req as any).session.set("user", "visitor");
    return res.json({ signed_in: true });
  });
  defaultRouter.get("/csrf-cookie/cached-form", async (_req: Tina4Request, res: Tina4Response) => render(res),
    [responseCache({ ttl: 60 })]);
  defaultRouter.get("/csrf-cookie/cached-plain", async (_req: Tina4Request, res: Tina4Response) => res.json({ plain: true }),
    [responseCache({ ttl: 60 })]);
  defaultRouter.post("/csrf-cookie/contact", async (_req: Tina4Request, res: Tina4Response) => res.json({ sent: true })).noAuth();

  const port = await freePort();
  mkdirSync(join(tmpDir, "src", "routes"), { recursive: true });
  const server = await startServer({
    port,
    host: "127.0.0.1",
    routesDir: join(tmpDir, "src", "routes"),
    modelsDir: join(tmpDir, "src", "models"),
    staticDir: join(tmpDir, "public"),
  });
  base = `http://127.0.0.1:${port}`;

  try {
    // ── csrf-anon-cookie-issued ─────────────────────────────────────
    console.log("-- csrf-anon-cookie-issued --");

    await check("an anonymous form render sets the signed csrf cookie", async () => {
      const visitor = new Browser();
      const token = await visitor.token();
      const setCookie = visitor.csrfSetCookie();
      if (!setCookie) return `no ${NAME} cookie in ${JSON.stringify(visitor.setCookies)}`;
      const cookie = setCookie.split(";")[0].slice(NAME.length + 1);
      const [value, signature] = cookie.split(".");
      const c = claims(token);
      return /^[A-Za-z0-9_-]{43}$/.test(value)
        && signature === signatureOf(value)
        && JSON.stringify(attributesOf(setCookie)) === JSON.stringify(COOKIE.attributes)
        && c.type === "form"
        && !("session_id" in c)
        && c[COOKIE.binding_claim] === bindingOf(value)
        && !token.includes(value)
        && !visitor.setCookies.some((v) => v.startsWith("tina4_session="))
        || `cookie=${setCookie} claims=${JSON.stringify(c)}`;
    });

    await check("the csrf cookie is secure on an https request", async () => {
      const plain = new Browser();
      const https = new Browser();
      await plain.token();
      await https.token("/csrf-cookie/form", { "x-forwarded-proto": "https" });
      const plainAttrs = attributesOf(plain.csrfSetCookie());
      const httpsAttrs = attributesOf(https.csrfSetCookie());
      return (plain.csrfSetCookie() !== null && !plainAttrs.includes("Secure")
        && JSON.stringify(httpsAttrs) === JSON.stringify([...COOKIE.attributes, "Secure"]))
        || `plain=${plain.csrfSetCookie()} https=${https.csrfSetCookie()}`;
    });

    await check("an anonymous form render stores no session", async () => {
      const before = storedSessions();
      const visitor = new Browser();
      for (let i = 0; i < 3; i++) await visitor.token();
      await new Browser().token();
      const after = storedSessions();
      return (JSON.stringify(after) === JSON.stringify(before) && !visitor.cookies.has("tina4_session"))
        || `before=${before.length} after=${after.length} cookies=${[...visitor.cookies.keys()]}`;
    });

    await check("a valid csrf cookie is reused not reissued", async () => {
      const visitor = new Browser();
      const first = await visitor.token();
      const cookie = visitor.cookies.get(NAME);
      const second = await visitor.token();
      const reissued = visitor.csrfSetCookie();
      const sameBinding = claims(second)[COOKIE.binding_claim] === claims(first)[COOKIE.binding_claim];
      const firstPost = await visitor.post(first);
      const secondPost = await visitor.post(second);
      return (cookie !== undefined && reissued === null && visitor.cookies.get(NAME) === cookie && sameBinding
        && firstPost === 200 && secondPost === 200)
        || `reissued=${reissued} sameBinding=${sameBinding} posts=${firstPost},${secondPost}`;
    });

    await check("the csrf cookie and binding match the known answer", async () => {
      const helper = await import("../packages/core/src/csrfCookie.ts");
      const answer = COOKIE.known_answer;
      return (helper.CSRF_COOKIE_NAME === NAME
        && helper.CSRF_BINDING_CLAIM === COOKIE.binding_claim
        && helper.signCsrfCookie(answer.value, answer.secret) === answer.cookie
        && helper.csrfCookieBinding(answer.value, answer.secret) === answer.binding
        && helper.verifiedCsrfCookieValue(answer.cookie, answer.secret) === answer.value
        && helper.verifiedCsrfCookieValue(answer.cookie, answer.secret + "x") === null
        && helper.newCsrfCookieValue().length === 43)
        || "the helper disagrees with the known answer";
    });

    // ── csrf-anon-cookie-binding ────────────────────────────────────
    console.log("-- csrf-anon-cookie-binding --");

    await check("an anonymous form token with its csrf cookie passes", async () => {
      const visitor = new Browser();
      const status = await visitor.post(await visitor.token());
      return status === 200 || `got ${status}`;
    });

    await check("an anonymous form token without its csrf cookie is rejected", async () => {
      const visitor = new Browser();
      const token = await visitor.token();
      visitor.cookies.delete(NAME);
      const { status, text } = await visitor.request("POST", "/csrf-cookie/contact", { formToken: token });
      return (status === 403 && text.includes("CSRF_INVALID")) || `got ${status} ${text}`;
    });

    await check("a tampered csrf cookie is rejected", async () => {
      const visitor = new Browser();
      const token = await visitor.token();
      const [value, signature] = (visitor.cookies.get(NAME) ?? ".").split(".");
      visitor.cookies.set(NAME, `${value}.${(signature[0] === "A" ? "B" : "A") + signature.slice(1)}`);
      const status = await visitor.post(token);
      return status === 403 || `got ${status}`;
    });

    await check("an unsigned csrf cookie is rejected", async () => {
      const visitor = new Browser();
      const token = await visitor.token();
      visitor.cookies.set(NAME, (visitor.cookies.get(NAME) ?? "").split(".")[0]);
      const status = await visitor.post(token);
      return status === 403 || `got ${status}`;
    });

    await check("a csrf cookie from another visitor is rejected", async () => {
      const victim = new Browser();
      const attacker = new Browser();
      await victim.token();
      const stolen = await attacker.token();
      attacker.cookies.set(NAME, victim.cookies.get(NAME) ?? "");
      const status = await attacker.post(stolen);
      return status === 403 || `got ${status}`;
    });

    // ── csrf-session-wins ───────────────────────────────────────────
    console.log("-- csrf-session-wins --");

    await check("a visitor with a session gets a session bound token and no csrf cookie", async () => {
      const visitor = new Browser();
      await visitor.request("GET", "/csrf-cookie/login");
      if (!visitor.cookies.has("tina4_session")) return "the login did not start a session";
      const token = await visitor.token();
      const c = claims(token);
      const status = await visitor.post(token);
      return (visitor.csrfSetCookie() === null && !visitor.cookies.has(NAME) && Boolean(c.session_id)
        && !(COOKIE.binding_claim in c) && status === 200)
        || `claims=${JSON.stringify(c)} status=${status}`;
    });

    // ── csrf-cookie-page-never-cached ───────────────────────────────
    console.log("-- csrf-cookie-page-never-cached --");

    await check("a page that issues the csrf cookie is marked no store", async () => {
      const visitor = new Browser();
      await visitor.token();
      const plain = visitor.headers.get("cache-control");
      // A Cache-Control the route set does not reopen the page to caches.
      const other = new Browser();
      await other.token("/csrf-cookie/public-form");
      const routeSet = other.headers.get("cache-control");
      return (visitor.csrfSetCookie() !== null && plain === COOKIE.cache_control
        && other.csrfSetCookie() !== null && routeSet === COOKIE.cache_control)
        || `plain=${plain} routeSet=${routeSet}`;
    });

    await check("a page that reuses the csrf cookie is still marked no store", async () => {
      const visitor = new Browser();
      await visitor.token();
      await visitor.token();
      const header = visitor.headers.get("cache-control");
      return (visitor.csrfSetCookie() === null && header === COOKIE.cache_control) || `cache-control=${header}`;
    });

    await check("a page that issues the csrf cookie is never stored by the response cache", async () => {
      // The cache is live on this server: a plain page is stored and served again.
      await new Browser().request("GET", "/csrf-cookie/cached-plain");
      const probe = new Browser();
      await probe.request("GET", "/csrf-cookie/cached-plain");
      if (probe.headers.get("x-cache") !== "HIT") return `the control page was not cached: ${probe.headers.get("x-cache")}`;

      const first = new Browser();
      const second = new Browser();
      const firstToken = await first.token("/csrf-cookie/cached-form");
      const secondToken = await second.token("/csrf-cookie/cached-form");
      const secondCache = second.headers.get("x-cache");
      const secondCookie = second.csrfSetCookie();
      const firstPost = await first.post(firstToken);
      const secondPost = await second.post(secondToken);
      return (secondCache !== "HIT" && secondCookie !== null && secondToken !== firstToken
        && firstPost === 200 && secondPost === 200)
        || `x-cache=${secondCache} cookie=${secondCookie} sameToken=${secondToken === firstToken} posts=${firstPost},${secondPost}`;
    });
  } finally {
    server.close();
    defaultRouter.clear();
    MiddlewareRunner.reset();
    for (const m of savedMiddleware) MiddlewareRunner.use(m);
  }
}

main()
  .catch((error) => {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m the suite threw: ${error?.stack ?? error}`);
  })
  .finally(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    resetTrustedProxyCache();
    rmSync(tmpDir, { recursive: true, force: true });

    console.log(`\n${"=".repeat(50)}`);
    console.log(`  Results: \x1b[32m${passed} passed\x1b[0m, \x1b[31m${failed} failed\x1b[0m`);
    console.log(`${"=".repeat(50)}\n`);

    exitOnceDrained(failed > 0 ? 1 : 0);
  });
