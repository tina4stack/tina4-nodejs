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
 * HSTS and the WSDL go through TestClient (the real pipeline; its peer is
 * 127.0.0.1). The same-origin check is the exported function, called with the
 * request shape it reads.
 *
 * Run with: npx tsx test/forwardedProtoTrust.test.ts
 */
import { defaultRouter, get, TestClient, SecurityHeadersMiddleware, MiddlewareRunner } from "../packages/core/src/index.ts";
import type { Tina4Request, Tina4Response } from "../packages/core/src/index.ts";
import { isSameOriginRequest } from "../packages/core/src/middleware.ts";
import { WSDLService } from "../packages/core/src/wsdl.ts";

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

  const request = (peer: string, extra: Record<string, string> = {}) => ({
    headers: { host: "app.example", "x-forwarded-proto": "https", origin: "https://app.example", ...extra },
    socket: { remoteAddress: peer },
  });

  delete process.env.TINA4_TRUSTED_PROXIES;
  assert("forwarded proto from an unlisted peer does not make an https origin same origin",
    isSameOriginRequest(request("203.0.113.9")) === false);
  assert("forwarded host from an unlisted peer does not decide the same origin host",
    isSameOriginRequest(request("203.0.113.9", {
      host: "other.example", "x-forwarded-host": "app.example", origin: "https://app.example",
    })) === false);

  process.env.TINA4_TRUSTED_PROXIES = "127.0.0.1";
  assert("forwarded proto from a listed proxy decides the same origin scheme",
    isSameOriginRequest(request("127.0.0.1")) === true);

  // WSDL: the endpoint address in the generated WSDL.
  class Probe extends WSDLService {
    serviceName = "Probe";
    serviceUrl = "/probe";
  }
  const wsdlUrl = (peer: string): string => {
    let body = "";
    let handler: ((req: unknown, res: unknown) => void) | undefined;
    new Probe().register({ get: (_path: string, h: (req: unknown, res: unknown) => void) => { handler = h; } } as never);
    handler!(
      { headers: { host: "app.example", "x-forwarded-proto": "https" }, socket: { remoteAddress: peer } },
      { send: (b: string) => { body = String(b); }, header: () => undefined, setHeader: () => undefined },
    );
    // The endpoint address the WSDL publishes (soap:address location).
    return /<soap:address location="([^"]*)"/.exec(body)?.[1] ?? `no address in: ${body.slice(0, 200)}`;
  };
  delete process.env.TINA4_TRUSTED_PROXIES;
  const plain = wsdlUrl("203.0.113.9");
  assert("forwarded proto from an unlisted peer does not set the wsdl endpoint scheme",
    plain === "http://app.example/probe", plain);
  process.env.TINA4_TRUSTED_PROXIES = "127.0.0.1";
  const proxied = wsdlUrl("127.0.0.1");
  assert("forwarded proto from a listed proxy sets the wsdl endpoint scheme",
    proxied === "https://app.example/probe", proxied);
} finally {
  if (saved.hsts === undefined) delete process.env.TINA4_HSTS; else process.env.TINA4_HSTS = saved.hsts;
  if (saved.trusted === undefined) delete process.env.TINA4_TRUSTED_PROXIES; else process.env.TINA4_TRUSTED_PROXIES = saved.trusted;
  MiddlewareRunner.reset();
  defaultRouter.clear();
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
