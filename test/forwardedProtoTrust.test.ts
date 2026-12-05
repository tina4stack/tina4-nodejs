/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * X-Forwarded-Proto (and X-Forwarded-Host) count for HSTS, the CORS
 * same-origin check and the WSDL endpoint address only when they come from a
 * proxy listed in TINA4_TRUSTED_PROXIES. The same cases exist in the other
 * three frameworks.
 *
 * Everything goes through TestClient (the real pipeline; its peer is
 * 127.0.0.1): HSTS on a route response, the same-origin check and the WSDL
 * endpoint address read by real routes. No stand-ins.
 *
 * Run with: npx tsx test/forwardedProtoTrust.test.ts
 */
import { defaultRouter, get, TestClient, SecurityHeadersMiddleware, MiddlewareRunner } from "../packages/core/src/index.ts";
import type { Tina4Request, Tina4Response } from "../packages/core/src/index.ts";
import { isSameOriginRequest } from "../packages/core/src/middleware.ts";
import { WSDLService } from "../packages/core/src/wsdl.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let pass = 0;
let fail = 0;
function assert(name: string, condition: boolean, detail = "") {
  if (condition) { console.log(`  \x1b[32mPASS\x1b[0m ${name}`); pass++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); fail++; }
}

console.log("=== Forwarded proto trust ===\n");

const saved = { hsts: process.env.TINA4_HSTS, trusted: process.env.TINA4_TRUSTED_PROXIES };
const LOCAL = "127.0.0.1, ::1, ::ffff:127.0.0.1";
const HSTS = "31536000";

defaultRouter.clear();
MiddlewareRunner.reset();
MiddlewareRunner.use(SecurityHeadersMiddleware);
get("/forwarded-probe", async (_req: Tina4Request, res: Tina4Response) => res.json({ ok: true }));
const client = new TestClient();

async function hsts(): Promise<string | undefined> {
  const r = await client.get("/forwarded-probe", { headers: { "x-forwarded-proto": "https" } });
  return r.headers["strict-transport-security"];
}

try {
  process.env.TINA4_HSTS = HSTS;
  delete process.env.TINA4_TRUSTED_PROXIES;
  const unlisted = await hsts();
  assert("forwarded proto from an unlisted peer does not turn on hsts", unlisted === undefined, String(unlisted));

  process.env.TINA4_TRUSTED_PROXIES = LOCAL;
  const listed = await hsts();
  assert("forwarded proto from a listed proxy turns on hsts",
    listed === `max-age=${HSTS}; includeSubDomains`, String(listed));

  // The same-origin check and the WSDL endpoint address, read by real routes
  // through the real pipeline (TestClient's peer is 127.0.0.1).
  get("/forwarded-same-origin", async (req: Tina4Request, res: Tina4Response) =>
    res.json({ same: isSameOriginRequest(req as never) }));
  class Probe extends WSDLService {
    serviceName = "Probe";
    serviceUrl = "/probe";
  }
  new Probe().register({ get } as never);

  const sameOrigin = async (headers: Record<string, string>): Promise<unknown> =>
    (await client.get("/forwarded-same-origin", { headers })).json();
  const wsdlAddress = async (): Promise<string> => {
    const body = (await client.get("/probe", { headers: { "x-forwarded-proto": "https" } })).body;
    return /<soap:address location="([^"]*)"/.exec(body)?.[1] ?? `no address in: ${body.slice(0, 200)}`;
  };
  const HTTPS_ORIGIN = { "x-forwarded-proto": "https", origin: "https://localhost:7148" };

  delete process.env.TINA4_TRUSTED_PROXIES;
  let same = await sameOrigin(HTTPS_ORIGIN);
  assert("forwarded proto from an unlisted peer does not make an https origin same origin",
    JSON.stringify(same) === '{"same":false}', JSON.stringify(same));
  same = await sameOrigin({ "x-forwarded-host": "app.example", origin: "http://app.example" });
  assert("forwarded host from an unlisted peer does not decide the same origin host",
    JSON.stringify(same) === '{"same":false}', JSON.stringify(same));
  const plain = await wsdlAddress();
  assert("forwarded proto from an unlisted peer does not set the wsdl endpoint scheme",
    plain === "http://localhost:7148/probe", plain);

  process.env.TINA4_TRUSTED_PROXIES = LOCAL;
  same = await sameOrigin(HTTPS_ORIGIN);
  assert("forwarded proto from a listed proxy decides the same origin scheme",
    JSON.stringify(same) === '{"same":true}', JSON.stringify(same));
  const proxied = await wsdlAddress();
  assert("forwarded proto from a listed proxy sets the wsdl endpoint scheme",
    proxied === "https://localhost:7148/probe", proxied);
} finally {
  if (saved.hsts === undefined) delete process.env.TINA4_HSTS; else process.env.TINA4_HSTS = saved.hsts;
  if (saved.trusted === undefined) delete process.env.TINA4_TRUSTED_PROXIES; else process.env.TINA4_TRUSTED_PROXIES = saved.trusted;
  MiddlewareRunner.reset();
  defaultRouter.clear();
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) exitOnceDrained(1);
