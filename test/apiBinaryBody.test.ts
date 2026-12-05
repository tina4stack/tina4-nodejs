/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The buffered Api verbs keep a binary response body byte-for-byte
 * (tina4-nodejs#234, ADR-0109).
 *
 * readResponse() decoded every body as UTF-8, so each byte that is not valid
 * UTF-8 came back as U+FFFD: an image fetched through Api was destroyed while
 * its status and headers arrived intact, and streamBytes() kept the bytes but
 * gave no status or headers. PHP and Ruby already returned the raw bytes; Node
 * and Python now match them:
 *
 *   - a body that is valid UTF-8 is still decoded (and JSON-parsed when it
 *     parses), exactly as before;
 *   - a body that is NOT valid UTF-8 comes back as a Buffer, with the usual
 *     http_code and headers, on a 2xx and on an error status alike.
 *
 * Every case is a real round trip to a real local node:http server. No mocks,
 * no injected transport.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Api } from "../packages/core/src/api.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let passed = 0;
let failed = 0;
function assert(label: string, condition: boolean): void {
  // Labels only: a FAIL line never echoes data received over the socket
  // (CodeQL js/log-injection).
  if (condition) { passed++; console.log(`  \x1b[32mPASS\x1b[0m ${label}`); }
  else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${label}`); }
}

const ALL_BYTES = Buffer.alloc(512);
for (let i = 0; i < 512; i++) ALL_BYTES[i] = i % 256;
const IMAGE = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x80, 0x9c, 0x00, 0x00]), ALL_BYTES]);
const TEXT = "café ✓ a\u0000b";

const server = http.createServer((req, res) => {
  const send = (status: number, type: string, body: Buffer) => {
    res.writeHead(status, { "Content-Type": type, "Content-Length": String(body.length) });
    res.end(body);
  };
  if (req.method === "POST") {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => send(200, "application/octet-stream", Buffer.concat(chunks)));
    return;
  }
  if (req.url === "/photo.jpg") send(200, "image/jpeg", IMAGE);
  else if (req.url === "/text") send(200, "text/plain; charset=utf-8", Buffer.from(TEXT, "utf8"));
  else if (req.url === "/json") send(200, "application/json", Buffer.from(JSON.stringify({ name: "café" }), "utf8"));
  else if (req.url === "/missing.bin") send(404, "application/octet-stream", Buffer.from([0xff, 0xfe, 0x00, 0x67, 0x6f, 0x6e, 0x65]));
  else send(404, "text/plain", Buffer.from("not found"));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

try {
  console.log("=== Api buffered verbs: binary body (real server) ===");
  const api = new Api(base);

  {
    const r = await api.get("/photo.jpg");
    assert("binary_body_is_a_buffer", Buffer.isBuffer(r.body));
    assert("binary_body_is_byte_for_byte", Buffer.isBuffer(r.body) && (r.body as Buffer).equals(IMAGE));
    assert("binary_body_keeps_status_and_headers",
      r.http_code === 200 && r.headers["content-type"] === "image/jpeg" && r.error === null);
  }

  {
    const r = await api.sendRequest("POST", "/echo", IMAGE, "application/octet-stream");
    assert("binary_request_body_round_trips_through_sendRequest",
      r.http_code === 200 && Buffer.isBuffer(r.body) && (r.body as Buffer).equals(IMAGE));
  }

  {
    const r = await api.get("/missing.bin");
    assert("binary_error_body_is_kept_as_bytes_too",
      r.http_code === 404 && Buffer.isBuffer(r.body)
        && (r.body as Buffer).equals(Buffer.from([0xff, 0xfe, 0x00, 0x67, 0x6f, 0x6e, 0x65])));
  }

  {
    const r = await api.get("/text");
    assert("utf8_text_body_is_still_a_decoded_string", r.body === TEXT);
  }

  {
    const r = await api.get("/json");
    assert("json_body_is_still_parsed", JSON.stringify(r.body) === JSON.stringify({ name: "café" }));
  }
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
exitOnceDrained(failed > 0 ? 1 : 0);
