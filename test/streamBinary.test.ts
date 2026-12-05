/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * res.stream() must send binary chunks byte-for-byte (tina4-nodejs#228).
 *
 * stream() accepted `AsyncIterable<string | Buffer>` but turned every Buffer
 * chunk into a string with `chunk.toString()`, so each byte that is not valid
 * UTF-8 reached the client as U+FFFD (`ef bf bd`). A JPEG became garbage.
 *
 * The keep-alive heartbeat also wrote `: keep-alive` SSE comment lines into
 * every stream, whatever its content type, so a long binary download got
 * text spliced into its body. It now runs for `text/event-stream` only.
 *
 * Every case drives a REAL startServer() over a REAL socket and compares the
 * received bytes with the sent bytes. No mocks.
 */
import http from "node:http";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, Router } from "../packages/core/src/index.ts";
import { exitOnceDrained } from "../packages/core/src/server.ts";

let passed = 0;
let failed = 0;
function assert(label: string, condition: boolean): void {
  // Labels only: a FAIL line never echoes data received over the socket
  // (CodeQL js/log-injection).
  if (condition) { passed++; console.log(`  \x1b[32mPASS\x1b[0m ${label}`); }
  else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${label}`); }
}

process.env.TINA4_RATE_LIMIT = "100000";
process.env.TINA4_NO_BROWSER = "true";
// A short heartbeat so the slow-stream cases below cross several beats.
process.env.TINA4_SSE_HEARTBEAT = "0.05";

const PORT = 3791;
const root = mkdtempSync(join(tmpdir(), "tina4-stream-binary-"));
mkdirSync(join(root, "src/routes"), { recursive: true });

// Every byte value 0..255 twice, then the start of a JPEG: lone continuation
// bytes, 0xff/0xfe (never valid UTF-8) and NUL bytes throughout.
const ALL_BYTES = Buffer.alloc(512);
for (let i = 0; i < 512; i++) ALL_BYTES[i] = i % 256;
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x80, 0x9c, 0x00, 0x00]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

Router.get("/stream-binary/buffers", async (_req: any, res: any) =>
  res.stream((async function* () {
    yield JPEG_HEAD;
    yield ALL_BYTES;
  })(), "application/octet-stream"));

Router.get("/stream-binary/uint8", async (_req: any, res: any) =>
  res.stream((async function* () {
    yield new Uint8Array(JPEG_HEAD);
    // A view onto the middle of a larger buffer: only the viewed bytes go out.
    const backing = new Uint8Array([0x41, 0xc3, 0x28, 0x00, 0xff, 0x42]);
    yield backing.subarray(1, 5);
  })(), "application/octet-stream"));

// "é" is c3 a9: split across two chunks, each half alone is invalid UTF-8.
Router.get("/stream-binary/split-multibyte", async (_req: any, res: any) =>
  res.stream((async function* () {
    yield Buffer.from([0x63, 0x61, 0x66, 0xc3]);
    yield Buffer.from([0xa9]);
  })(), "text/plain; charset=utf-8"));

Router.get("/stream-binary/mixed", async (_req: any, res: any) =>
  res.stream((async function* () {
    yield "naïve ";
    yield Buffer.from([0x00, 0xff]);
    yield " ✓";
  })(), "application/octet-stream"));

Router.get("/stream-binary/slow-octets", async (_req: any, res: any) =>
  res.stream((async function* () {
    yield Buffer.from([0x01, 0x02]);
    await sleep(300);
    yield Buffer.from([0x03, 0x04]);
  })(), "application/octet-stream"));

Router.get("/stream-binary/slow-sse", async (_req: any, res: any) =>
  res.stream((async function* () {
    yield "data: one\n\n";
    await sleep(300);
    yield "data: two\n\n";
  })()));

function fetchBytes(path: string): Promise<{ status: number; contentType: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: PORT, path, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        contentType: String(res.headers["content-type"] ?? ""),
        body: Buffer.concat(chunks),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

const server = await startServer({ port: PORT, host: "127.0.0.1", basePath: root });

try {
  console.log("=== res.stream() binary chunks (real server) ===");

  {
    const r = await fetchBytes("/stream-binary/buffers");
    const expected = Buffer.concat([JPEG_HEAD, ALL_BYTES]);
    assert("buffer_chunks_arrive_byte_for_byte", r.status === 200 && r.body.equals(expected));
    assert("buffer_chunks_keep_the_declared_content_type", r.contentType === "application/octet-stream");
  }

  {
    const r = await fetchBytes("/stream-binary/uint8");
    const expected = Buffer.concat([JPEG_HEAD, Buffer.from([0xc3, 0x28, 0x00, 0xff])]);
    assert("uint8array_chunks_and_views_arrive_byte_for_byte", r.body.equals(expected));
  }

  {
    const r = await fetchBytes("/stream-binary/split-multibyte");
    assert("multibyte_character_split_across_chunks_is_intact",
      r.body.equals(Buffer.from("café", "utf8")));
  }

  {
    const r = await fetchBytes("/stream-binary/mixed");
    const expected = Buffer.concat([Buffer.from("naïve ", "utf8"), Buffer.from([0x00, 0xff]), Buffer.from(" ✓", "utf8")]);
    assert("string_chunks_are_utf8_and_buffer_chunks_raw_in_one_stream", r.body.equals(expected));
  }

  {
    const r = await fetchBytes("/stream-binary/slow-octets");
    assert("non_sse_stream_gets_no_keepalive_comment_in_its_body",
      r.body.equals(Buffer.from([0x01, 0x02, 0x03, 0x04])));
  }

  {
    const r = await fetchBytes("/stream-binary/slow-sse");
    const text = r.body.toString("utf8");
    assert("sse_stream_still_gets_the_keepalive_heartbeat",
      text.includes(": keep-alive\n\n") && text.startsWith("data: one\n\n") && text.endsWith("data: two\n\n"));
  }
} finally {
  server.close();
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
exitOnceDrained(failed > 0 ? 1 : 0);
