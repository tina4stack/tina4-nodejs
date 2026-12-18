/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The real app test/middlewareHooksContract.test.ts boots (ADR-0123). A helper,
 * not a suite. PORT is the port; TEST_MODE is global, route or fine.
 */
import { join } from "node:path";
import { startServer, get, MiddlewareRunner } from "../packages/core/src/index.ts";

/** Reads like a guard, but a hook has to be static. */
class Guard {
  static check(_req: any, res: any) { return res.json({ error: "no" }, 403); }
  beforeCheck(_req: any, res: any) { return res.json({ error: "no" }, 403); }
}
class OnlyBefore {
  static beforeCheck() { return undefined; }
}
class OnlyAfter {
  static afterCheck(_req: any, res: any) { res.header("X-After", "ran"); }
}
class Inherits extends OnlyAfter {}

const passes = (_req: any, _res: any, next: () => void) => next();
const page = (_req: any, res: any) => res.text("the page");
const mode = process.env.TEST_MODE;

get("/fine", (_req: any, res: any) => res.text("fine")).middleware(OnlyBefore as never, Inherits as never, passes as never, "ResponseCache:1" as never);
get("/late", page);
get("/attach", (_req: any, res: any) => {
  // Routes are fixed at start in Node; a global can still be registered later.
  MiddlewareRunner.use(Guard);
  return res.text("attached");
});
if (mode === "global") MiddlewareRunner.use(Guard);
if (mode === "route") get("/admin", page).middleware(Guard as never);

await startServer({
  port: Number(process.env.PORT),
  host: "127.0.0.1",
  routesDir: join(process.cwd(), "src", "routes"),
} as never);
console.log("middleware-hooks-app: serving");
