/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The app test/requestBodyDeepJson.test.ts boots. A helper, not a suite. PORT
 * is the port. /deep/echo says what kind of body reached it, never the body
 * itself, so the answer is about parsing and not about writing JSON back out.
 */
import { join } from "node:path";
import { startServer, get, post } from "../packages/core/src/index.ts";

post("/deep/echo", (req: any, res: any) => res.json({
  type: Array.isArray(req.body) ? "list" : typeof req.body,
  length: typeof req.body === "string" ? req.body.length : null,
})).noAuth();
get("/deep/alive", (_req: any, res: any) => res.json({ alive: true }));

await startServer({
  port: Number(process.env.PORT),
  host: "127.0.0.1",
  routesDir: join(process.cwd(), "src", "routes"),
} as never);
console.log("deep-json-app: serving");
