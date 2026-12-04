/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * WSDLService.register() on Tina4's own Router.
 *
 * Router.addRoute takes ONE route definition. register() called it as
 * addRoute(method, path, handler), so a service registered on the real
 * router answered nothing. This registers a service through register() and
 * fetches its WSDL, and posts a SOAP call, over the real front controller.
 *
 * No test doubles: the real defaultRouter, the real TestClient dispatch, a
 * real token for the (secure-by-default) POST.
 * Run with: npx tsx test/wsdlRegister.test.ts
 */
import { TestClient, defaultRouter, getToken, WSDLService } from "../packages/core/src/index.ts";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.error(`  FAIL ${name} ${detail}`); }
}

class RegisteredCalculator extends WSDLService {
  serviceName = "RegisteredCalculator";
  serviceUrl = "/wsdl-register/calculator";

  async Add(a: number, b: number): Promise<Record<string, unknown>> {
    return { Result: a + b };
  }
}
(RegisteredCalculator.prototype.Add as any)._wsdlOp = {
  name: "Add",
  input: { a: "int", b: "int" },
  output: { Result: "int" },
};

new RegisteredCalculator().register(defaultRouter);
const client = new TestClient();

console.log("=== WSDLService.register on the Tina4 router (Node) ===");
{
  const r = await client.get("/wsdl-register/calculator?wsdl");
  check("a service registered through register serves its wsdl over the router",
    r.status === 200 && r.body.includes("RegisteredCalculator") && r.body.includes("Add"),
    `status=${r.status} body=${r.body.slice(0, 120)}`);
  check("the wsdl is sent as xml", (r.headers["content-type"] ?? "").startsWith("text/xml"),
    `content-type=${r.headers["content-type"]}`);
}
{
  const envelope = '<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">'
    + "<soap:Body><Add><a>2</a><b>3</b></Add></soap:Body></soap:Envelope>";
  const r = await client.post("/wsdl-register/calculator", {
    body: envelope,
    headers: { "Content-Type": "text/xml", Authorization: `Bearer ${getToken({ sub: "wsdl-user" }, 600)}` },
  });
  check("a soap call reaches the registered service over the router",
    r.status === 200 && r.body.includes("<Result>5</Result>"), `status=${r.status} body=${r.body.slice(0, 200)}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
