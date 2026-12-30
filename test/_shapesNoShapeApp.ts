/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The app test/shapesNoShapeUnchanged.test.ts boots (feature 143, SHP-01): an
 * app that declares no shape anywhere. A helper, not a suite. PORT is the port.
 *
 * It imports nothing from the shapes module on purpose, so the same file runs
 * on the release before shapes, where the recording was made.
 */
import { join } from "node:path";
import { startServer, get, post } from "../packages/core/src/index.ts";

get("/plain/hello", (_req: any, res: any) => res.json({ hello: "world" }));
post("/plain/echo", (req: any, res: any) => res.json({ body: req.body })).noAuth();

await startServer({
  port: Number(process.env.PORT),
  host: "127.0.0.1",
  routesDir: join(process.cwd(), "src", "routes"),
} as never);
console.log("shapes-no-shape-app: serving");
