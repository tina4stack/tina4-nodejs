/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The app test/shapesContract.test.ts boots (feature 143, the route cases of
 * shapes_contract.json). A helper, not a suite. PORT is the port; the test
 * writes src/routes/shapes/discovered/post.ts into the working directory first,
 * a discovered route file that exports `accepts`.
 *
 * Every way a route takes a shape is here: `.accepts()` on the chain, the raw
 * definition's `accepts`, and the route file export. Each route has a handler
 * of its own, so no route borrows another's shape.
 */
import { join } from "node:path";
import { startServer, post, get, defaultRouter } from "../packages/core/src/index.ts";
import { OrderIn, StrictIn } from "./_shapesContractShapes.ts";
import { canonicalData, CALLS } from "./_shapesContractHandlers.ts";

function shaped(name: string) {
  const handler = (req: any, res: any) => {
    CALLS.n += 1;
    return res.json({ body: req.body ?? null, data: canonicalData(req.data) });
  };
  Object.defineProperty(handler, "name", { value: name });
  return handler;
}

/** Refuses with 403 before the handler when the request asks it to. */
const denyOnAsk = (req: any, res: any, next: () => void) => {
  if (req.header("x-deny") === "yes") return res.json({ denied: true }, 403);
  return next();
};

post("/shapes/orders", shaped("orders")).accepts(OrderIn).noAuth();
post("/shapes/strict", shaped("strict")).noAuth().accepts(StrictIn);
defaultRouter.addRoute({ method: "POST", pattern: "/shapes/option", handler: shaped("option"), noAuth: true, accepts: OrderIn });
post("/shapes/secured", shaped("secured")).accepts(OrderIn);
post("/shapes/guarded", shaped("guarded")).accepts(OrderIn).noAuth().middleware(denyOnAsk as never);
// A schema named in meta.requestSchema documents the body instead of the shape.
post("/shapes/documented", shaped("documented"), undefined, { requestSchema: "OrderDoc" }).accepts(OrderIn).noAuth();
post("/shapes/plain", (req: any, res: any) => {
  CALLS.n += 1;
  return res.json({ body: req.body ?? null, data: req.data });
}).noAuth();
get("/shapes/calls", (_req: any, res: any) => res.json({ calls: CALLS.n }));

await startServer({
  port: Number(process.env.PORT),
  host: "127.0.0.1",
  routesDir: join(process.cwd(), "src", "routes"),
} as never);
console.log("shapes-contract-app: serving");
