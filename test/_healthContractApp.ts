/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The real Tina4 app test/healthContract.test.ts boots in a child process
 * (ADR-0046). A helper, not a suite: test/run-all.ts never collects `_*.ts`.
 *
 * Everything it does is selected by environment variables, so each case boots
 * the same app with a different setting - exactly how an operator configures
 * a deployed one:
 *
 *   PORT                 the port to serve on
 *   TEST_BLOCKING_MW=1   a dependency-style global middleware that answers 503
 *                        to every request it sees and records the path in
 *                        TEST_HITS_FILE
 *   TEST_CONFLICT        METHOD:/path - an application route on that exact path
 *   TEST_READY_MODES     comma list of readiness checks to register (below)
 *   TEST_PG_URL          the lab PostgreSQL, for the pg* modes
 *   TEST_DEAD_URL        a PostgreSQL URL the parent test controls (a real TCP
 *                        relay it can cut or blackhole after boot)
 *
 * GET /slow answers "drained" after 6 seconds: the in-flight request a graceful
 * shutdown must let finish (readiness-during-shutdown).
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { startServer, get, post, Readiness, MiddlewareRunner } from "../packages/core/src/index.ts";
import { Database } from "../packages/orm/src/index.ts";

const HITS = process.env.TEST_HITS_FILE ?? "";

class Blocker {
  /** Pre-match, so it sees every request - a matched route, a 404, a probe. */
  static preMatch = true;

  static beforeBlock(req: any, res: any): [any, any] {
    appendFileSync(HITS, `${req.path}\n`);
    res.text("blocked by middleware", 503);
    return [req, res];
  }
}

if (process.env.TEST_BLOCKING_MW === "1") MiddlewareRunner.use(Blocker as never);

get("/register-more", (_req: any, res: any) => {
  // Routes added while the server is serving (a hot reload does the same).
  const router = (globalThis as any).__tina4_router;
  for (let n = 0; n < 5; n++) {
    router.addRoute({ method: "GET", pattern: `/late/${n}`, handler: (_q: any, r: any) => r.text(`late ${n}`) });
  }
  return res.text("registered");
});

get("/slow", async (_req: any, res: any) => {
  await new Promise((r) => setTimeout(r, 6000));
  return res.text("drained");
});

// A CMS-style catch-all: it must never answer a system path.
get("/{slug}", (req: any, res: any) => res.text(`cms page ${req.params.slug}`));

const conflict = process.env.TEST_CONFLICT ?? "";
if (conflict) {
  const [method, path] = [conflict.slice(0, conflict.indexOf(":")), conflict.slice(conflict.indexOf(":") + 1)];
  (method === "GET" ? get : post)(path, (_req: any, res: any) => res.text("the application's own probe"));
}

const modes = new Set((process.env.TEST_READY_MODES ?? "").split(",").filter(Boolean));
if (modes.has("pass")) Readiness.register("alpha", () => true);
if (modes.has("async")) Readiness.register("epsilon", async () => true);
if (modes.has("fail")) Readiness.register("beta", () => false);
if (modes.has("throw")) {
  Readiness.register("gamma", () => { throw new Error("db.internal.example:5432 password=hunter2"); });
}
if (modes.has("malformed")) Readiness.register("delta", () => "yes");
if (modes.has("pg")) await Database.create(process.env.TEST_PG_URL!);
if (modes.has("dead_db")) await Database.create(process.env.TEST_DEAD_URL!, undefined, undefined, 1);
if (modes.has("pg_sleep")) {
  const sleeper = await Database.create(process.env.TEST_PG_URL!, undefined, undefined, 3);
  Readiness.register("slow", async () => (await sleeper.fetchOne("SELECT pg_sleep(10)")) !== null);
}
if (modes.has("two_slow")) {
  const pair = await Database.create(process.env.TEST_PG_URL!, undefined, undefined, 3);
  Readiness.register("slow_a", async () => (await pair.fetchOne("SELECT pg_sleep(1.5)")) !== null);
  Readiness.register("slow_b", async () => (await pair.fetchOne("SELECT pg_sleep(1.5)")) !== null);
}
if (modes.has("unregister_db")) Readiness.unregister("database");

await startServer({
  port: Number(process.env.PORT),
  host: "127.0.0.1",
  routesDir: join(process.cwd(), "src", "routes"),
} as never);
console.log("health-contract-app: serving");
