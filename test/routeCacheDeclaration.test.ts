/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * A route declared cached is response-cached - the runner for
 * cache_contract.json `a-route-declared-cached-is-response-cached`.
 *
 * test/fixtures/cache_contract.json is a byte-identical copy of
 * tina4-documentation/plan/v3/fixtures/cache_contract.json; the Python, PHP
 * and Ruby suites read the same file and carry the same case names.
 *
 * `.cache()` used to set a flag no dispatch path read, so the documented
 * per-route cache did nothing: the handler ran on every request. Every case
 * runs against a REAL startServer() on a loopback socket over real HTTP, and
 * each handler counts its own calls, so a HIT is proven by the handler NOT
 * running.
 */
import { defaultRouter, startServer } from "../packages/core/src/index.ts";
import type { Tina4Request, Tina4Response } from "../packages/core/src/index.ts";
import { Frond } from "../packages/frond/src/engine.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";
import { freePort } from "./freePort.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

async function check(label: string, fn: () => Promise<boolean | string>) {
  try {
    const outcome = await fn();
    assert(label, outcome === true, outcome === true ? "" : String(outcome));
  } catch (error) {
    assert(label, false, String((error as Error)?.message ?? error));
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(join(here, "fixtures", "cache_contract.json"), "utf-8"));
const VALUES = FIXTURE.route_cache_declaration as {
  declared_ttl: number; default_ttl: number; response_max_age: number; hit_wait_seconds: number;
};

const ENV_KEYS = ["TINA4_SECRET", "TINA4_CACHE_BACKEND", "TINA4_CACHE_TTL", "TINA4_SESSION_BACKEND", "TINA4_SESSION_PATH"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const tmpDir = mkdtempSync(join(tmpdir(), "tina4-route-cache-"));
process.env.TINA4_SECRET = "route-cache-declaration-secret-0123456789";
process.env.TINA4_CACHE_BACKEND = "memory";
process.env.TINA4_SESSION_BACKEND = "file";
process.env.TINA4_SESSION_PATH = join(tmpDir, "sessions");
delete process.env.TINA4_CACHE_TTL;

const calls = new Map<string, number>();
const count = (name: string) => {
  calls.set(name, (calls.get(name) ?? 0) + 1);
  return calls.get(name)!;
};

let base = "";

async function get(path: string) {
  const reply = await fetch(base + path);
  const body = await reply.text();
  return { status: reply.status, headers: reply.headers, body };
}

const callsOf = (body: string) => JSON.parse(body).calls as number;
const ttlOf = (headers: Headers) => Number(headers.get("x-cache-ttl"));

async function main() {
  defaultRouter.clear();
  const ttl = VALUES.declared_ttl;
  const json = (name: string) => async (_req: Tina4Request, res: Tina4Response) => res.json({ calls: count(name) });

  defaultRouter.get("/route-cache/declared", json("declared")).cache(ttl);
  defaultRouter.get("/route-cache/chained-default", json("chained-default")).cache();
  defaultRouter.get("/route-cache/no-store", async (_req: Tina4Request, res: Tina4Response) => {
    res.header("Cache-Control", "no-store");
    return res.json({ calls: count("no-store") });
  }).cache(ttl);
  defaultRouter.get("/route-cache/max-age", async (_req: Tina4Request, res: Tina4Response) => {
    res.header("Cache-Control", `max-age=${VALUES.response_max_age}`);
    return res.json({ calls: count("max-age") });
  }).cache(ttl);
  defaultRouter.get("/route-cache/form", async (_req: Tina4Request, res: Tina4Response) =>
    res.html(String(new Frond().renderString("{{ form_token_value() }}", {})))).cache(ttl);
  defaultRouter.get("/route-cache/plain", json("plain"));
  defaultRouter.get("/route-cache/ttl-clock", json("ttl-clock")).cache(ttl);
  defaultRouter.get("/route-cache/miss-lifetime", async (_req: Tina4Request, res: Tina4Response) => {
    res.header("Cache-Control", `max-age=${VALUES.response_max_age}`);
    return res.json({ calls: count("miss-lifetime") });
  }).cache(ttl);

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
    console.log("-- a-route-declared-cached-is-response-cached --");

    await check("a route declared cached is served from the response cache", async () => {
      const first = await get("/route-cache/declared");
      const second = await get("/route-cache/declared");
      return (first.headers.get("x-cache") === "MISS" && second.headers.get("x-cache") === "HIT"
        && callsOf(first.body) === 1 && callsOf(second.body) === 1)
        || `x-cache=${first.headers.get("x-cache")},${second.headers.get("x-cache")} calls=${first.body},${second.body}`;
    });

    await check("a route declared cached keeps its own ttl", async () => {
      await get("/route-cache/declared");
      const second = await get("/route-cache/declared");
      const seconds = ttlOf(second.headers);
      return (second.headers.get("x-cache") === "HIT" && seconds > VALUES.response_max_age && seconds <= ttl)
        || `x-cache=${second.headers.get("x-cache")} ttl=${second.headers.get("x-cache-ttl")}`;
    });

    await check("a route declared cached without a ttl uses the default ttl", async () => {
      const first = await get("/route-cache/chained-default");
      const second = await get("/route-cache/chained-default");
      const seconds = ttlOf(second.headers);
      return (first.headers.get("x-cache-ttl") === String(VALUES.default_ttl)
        && second.headers.get("x-cache") === "HIT" && seconds > ttl && seconds <= VALUES.default_ttl
        && callsOf(second.body) === 1)
        || `ttl=${first.headers.get("x-cache-ttl")},${second.headers.get("x-cache-ttl")} x-cache=${second.headers.get("x-cache")} calls=${second.body}`;
    });

    await check("a route declared cached never stores a no store response", async () => {
      const first = await get("/route-cache/no-store");
      const second = await get("/route-cache/no-store");
      return (second.headers.get("x-cache") !== "HIT" && callsOf(second.body) === callsOf(first.body) + 1)
        || `x-cache=${second.headers.get("x-cache")} calls=${first.body},${second.body}`;
    });

    await check("a route declared cached keeps a response no longer than its own max age", async () => {
      // Proven by expiry, not by X-Cache-TTL (whose meaning differs across the
      // four frameworks): within max-age the entry is served, and once max-age
      // has passed the handler runs again, although the route's own TTL has not.
      const first = await get("/route-cache/max-age");
      const second = await get("/route-cache/max-age");
      await new Promise((resolve) => setTimeout(resolve, (VALUES.response_max_age + 1) * 1000));
      const third = await get("/route-cache/max-age");
      return (first.headers.get("x-cache") === "MISS" && second.headers.get("x-cache") === "HIT"
        && callsOf(second.body) === 1 && third.headers.get("x-cache") !== "HIT" && callsOf(third.body) === 2)
        || `x-cache=${first.headers.get("x-cache")},${second.headers.get("x-cache")},${third.headers.get("x-cache")} calls=${first.body},${second.body},${third.body}`;
    });

    await check("a route declared cached never stores a page with a cookie bound form token", async () => {
      const first = await get("/route-cache/form");
      const second = await get("/route-cache/form");
      return (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(first.body.trim())
        && first.headers.get("cache-control") === "no-store"
        && second.headers.get("x-cache") !== "HIT"
        && second.body.trim() !== first.body.trim())
        || `cache-control=${first.headers.get("cache-control")} x-cache=${second.headers.get("x-cache")} same=${second.body.trim() === first.body.trim()}`;
    });

    await check("a route not declared cached is not cached", async () => {
      const first = await get("/route-cache/plain");
      const second = await get("/route-cache/plain");
      return (second.headers.get("x-cache") === null && callsOf(second.body) === callsOf(first.body) + 1)
        || `x-cache=${second.headers.get("x-cache")} calls=${first.body},${second.body}`;
    });

    console.log("-- x-cache-ttl-reports-the-entry-lifetime --");

    await check("a miss reports the lifetime the entry was stored with", async () => {
      const miss = await get("/route-cache/miss-lifetime");
      return (miss.headers.get("x-cache") === "MISS" && miss.headers.get("x-cache-ttl") === String(VALUES.response_max_age))
        || `x-cache=${miss.headers.get("x-cache")} ttl=${miss.headers.get("x-cache-ttl")}`;
    });

    await check("a hit reports the seconds the entry has left", async () => {
      const miss = await get("/route-cache/ttl-clock");
      await new Promise((resolve) => setTimeout(resolve, VALUES.hit_wait_seconds * 1000));
      const hit = await get("/route-cache/ttl-clock");
      const left = ttlOf(hit.headers);
      const expected = VALUES.declared_ttl - VALUES.hit_wait_seconds;
      return (miss.headers.get("x-cache") === "MISS" && miss.headers.get("x-cache-ttl") === String(VALUES.declared_ttl)
        && hit.headers.get("x-cache") === "HIT" && left >= expected - 1 && left <= expected && callsOf(hit.body) === 1)
        || `x-cache=${miss.headers.get("x-cache")},${hit.headers.get("x-cache")} ttl=${miss.headers.get("x-cache-ttl")},${hit.headers.get("x-cache-ttl")} calls=${hit.body}`;
    });

    await check("a response the cache does not store carries no x cache header", async () => {
      for (let i = 0; i < 2; i++) {
        const reply = await get("/route-cache/no-store");
        if (reply.headers.get("x-cache") !== null || reply.headers.get("x-cache-ttl") !== null) {
          return `x-cache=${reply.headers.get("x-cache")} ttl=${reply.headers.get("x-cache-ttl")}`;
        }
      }
      return true;
    });
  } finally {
    server.close();
    defaultRouter.clear();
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
    rmSync(tmpDir, { recursive: true, force: true });

    console.log(`\n${"=".repeat(50)}`);
    console.log(`  Results: \x1b[32m${passed} passed\x1b[0m, \x1b[31m${failed} failed\x1b[0m`);
    console.log(`${"=".repeat(50)}\n`);

    exitOnceDrained(failed > 0 ? 1 : 0);
  });
