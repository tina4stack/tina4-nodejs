/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The real Tina4 app that test/responseTypesContract.test.ts boots in a child
 * process (ADR-0050, response_types_contract.json).
 *
 * Helper, not a suite: the leading underscore keeps run-all.ts from collecting it.
 *
 * Every route is ordinary application code on the public surface. A case whose
 * answer is an error category (a type error, a refused status, a
 * ResponseSerializationError and its path) catches the error in the route and
 * answers what it caught, together with what the builder held right after the
 * refused call, so the suite can see over the wire that the refusal changed
 * nothing.
 *
 * Environment: RT_PORT (listen port), RT_ROOT (the temp project root, also the
 * working directory), RT_OUTSIDE (a temp dir outside the project), RT_FIFO
 * (a named pipe, POSIX only), RT_LINK (the symlink or junction case).
 */
import { join } from "node:path";
import * as core from "../packages/core/src/index.ts";
import { BaseModel, initDatabase, Point, ObjectId as DocId } from "../packages/orm/src/index.ts";
// The real MongoDB driver value types, re-exported by the mongodb devDependency.
import { Binary, Decimal128, Double, Int32, Long, ObjectId as BsonObjectId, Timestamp } from "mongodb";

const { startServer, get } = core;
// Read off the namespace so this app still boots against a framework that
// predates the error class: the suite then reports each case red, not one boot failure.
const ResponseSerializationError = (core as Record<string, unknown>).ResponseSerializationError as (new () => Error) | undefined;

const PORT = Number(process.env.RT_PORT);
const ROOT = process.env.RT_ROOT!;
const OUTSIDE = process.env.RT_OUTSIDE!;

/** An arbitrary application object with no response-data protocol. */
class Widget {
  secret = "w1dget-s3cret-value";
}

/** What a refused call threw, plus what the builder held right after it. */
function report(res: any, error: unknown): any {
  const e = error as { name?: string; message?: string; path?: string; constructor?: { name?: string } };
  const state = {
    status: res.getStatus(),
    contentType: res.getHeader("content-type") ?? null,
    body: res.getBody() === null ? null : String(res.getBody()),
  };
  const category =
    ResponseSerializationError && error instanceof ResponseSerializationError ? "ResponseSerializationError"
      : error instanceof TypeError ? "TypeError"
        : error instanceof RangeError ? "RangeError"
          : "other";
  return res.status(200).json({
    threw: true, category, name: e?.constructor?.name ?? null, path: e?.path ?? null,
    message: String(e?.message ?? ""), state,
  });
}

function attempt(res: any, call: () => unknown): any {
  try {
    call();
  } catch (error) {
    return report(res, error);
  }
  return res.status(200).json({ threw: false });
}

// ── automatic selection ───────────────────────────────────────────────────────
get("/a01", (_req: any, res: any) => { res.status(202).text("ok"); return res; });
get("/a02", async () => undefined);
get("/a03", (_req: any, res: any) => { res.json({ a: 1 }); });
get("/a04", () => ({ b: 2, a: 1 }));
get("/a05", () => "<h1>name</h1>");
get("/a06", () => "hello");
get("/a07", () => Buffer.from([0x00, 0xff]));
get("/a08/bool", () => true);
get("/a08/int", () => 42);
get("/a08/float", () => 1.5);
get("/a09", () => 404);
get("/a10", () => new Widget());

// ── explicit helpers and status ───────────────────────────────────────────────
get("/h01", (_req: any, res: any) => res.json(null));
get("/h02", (_req: any, res: any) => res.status(201).json({ id: 7 }));
get("/h03/html", (_req: any, res: any) => res.html("x"));
get("/h03/text", (_req: any, res: any) => res.text("x"));
get("/h03/xml", (_req: any, res: any) => res.xml("<a/>"));
get("/h03/binary", (_req: any, res: any) => res.binary(Buffer.from("x")));
get("/h03/png", (_req: any, res: any) => res.binary(Buffer.from("x"), undefined, "image/png"));
get("/h04", (_req: any, res: any) => res.error("VALIDATION_FAILED", "Email is required"));
const stringish = { toString: () => "<b>converted</b>" };
get("/h05/html", (_req: any, res: any) => attempt(res, () => res.html(stringish)));
get("/h05/text", (_req: any, res: any) => attempt(res, () => res.text(stringish)));
get("/h05/xml", (_req: any, res: any) => attempt(res, () => res.xml(stringish)));
get("/h06/{code}", (req: any, res: any) => attempt(res, () => res.status(Number(req.params.code))));

// ── strict JSON ───────────────────────────────────────────────────────────────
get("/j01", (_req: any, res: any) => res.json({ z: "café", a: "a/b", n: [1, 2] }));
get("/j02/a", () => ({ x: NaN }));
get("/j02/b", () => ({ x: Infinity }));
get("/j03", () => ({ n: 9007199254740992 }));
get("/j04", (_req: any, res: any) => {
  const a: Record<string, unknown> = {};
  a.self = a;
  return attempt(res, () => res.json(a));
});
get("/j04/indirect", (_req: any, res: any) => {
  const a: Record<string, unknown> = {};
  a.list = [{ back: a }];
  return attempt(res, () => res.json(a));
});
get("/j05", (_req: any, res: any) => attempt(res, () => res.json({ tags: new Set([1, 2]) })));
get("/j06/map", (_req: any, res: any) => attempt(res, () => res.json(new Map([[1, "a"]]))));
get("/j06/symbol", (_req: any, res: any) => attempt(res, () => res.json({ [Symbol("k")]: "a" })));
get("/j07", (_req: any, res: any) => attempt(res, () => res.json({ users: [{}, {}, { balance: new Widget() }] })));
get("/j08", (_req: any, res: any) => { res.header("X-Before", "1"); return { x: new Widget() }; });

// ── values JSON cannot hold natively ──────────────────────────────────────────
get("/t01", (_req: any, res: any) => res.json({ at: new Date(Date.UTC(2026, 11, 8, 10, 0, 0)) }));
get("/t03", (_req: any, res: any) => res.json({
  at: new Date(Date.UTC(2026, 11, 8, 10, 0, 0, 250)),
  ms100: new Date(Date.UTC(2026, 11, 8, 10, 0, 0, 100)),
  ms001: new Date(Date.UTC(2026, 11, 8, 10, 0, 0, 1)),
}));
get("/t04", (_req: any, res: any) => res.json({ d: "2026-12-08", midnight: new Date(Date.UTC(2026, 11, 8)) }));
get("/t05", (_req: any, res: any) => res.json({ b: Buffer.from("hi"), u: new Uint8Array([104, 105]) }));
// Node value types the framework or its drivers hand an application (not fixture cases).
get("/x01", (_req: any, res: any) => res.json({
  point: new Point(18.42, -33.92),
  doc: new DocId("65a1b2c3d4e5f60718293a4b"),
  oid: new BsonObjectId("65a1b2c3d4e5f60718293a4c"),
  dec: Decimal128.fromString("12.50"),
  long: Long.fromNumber(42),
  i32: new Int32(7),
  dbl: new Double(1.5),
  bin: new Binary(Buffer.from("hi")),
}));
get("/x02", (_req: any, res: any) => attempt(res, () => res.json({ at: new Timestamp({ t: 1, i: 1 }) })));
get("/x03", (_req: any, res: any) => attempt(res, () => res.json({ n: Long.fromString("9007199254740993") })));
get("/x04", (_req: any, res: any) => res.json({ a: 1, b: undefined, c: { d: undefined, e: null } }));
get("/x05", (_req: any, res: any) => attempt(res, () => res.json({ list: [1, undefined] })));
get("/x06", (_req: any, res: any) => attempt(res, () => res.json(undefined)));
get("/t06", (_req: any, res: any) => res.json({ id: "A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11" }));
get("/t07", (_req: any, res: any) => res.json({ price: "12.50", n: 12.5 }));

// ── real ORM and DatabaseResult values ────────────────────────────────────────
class RtItem extends BaseModel {
  static tableName = "rt_items";
  static fields = {
    id: { type: "integer" as const, primaryKey: true, autoIncrement: true },
    name: { type: "string" as const },
    at: { type: "datetime" as const },
    price: { type: "decimal" as const },
    data: { type: "text" as const },
  };
}

// The cluster boot (RT_NO_DB) runs this module in every worker; the database
// cases run on the single-process boot only.
const db = process.env.RT_NO_DB ? null : await initDatabase({ url: `sqlite:///${join(ROOT, "rt.db").replace(/\\/g, "/")}` });
if (db) {
  await db.execute("CREATE TABLE rt_items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, at TEXT, price NUMERIC, data BLOB)");
  await db.execute("INSERT INTO rt_items (name, at, price, data) VALUES (?, ?, ?, ?)", ["first", "2026-12-08T10:00:00", 12.5, Buffer.from("hi")]);
  await db.execute("INSERT INTO rt_items (name, at, price, data) VALUES (?, ?, ?, ?)", ["second", "2026-12-09T11:30:00", 7.25, Buffer.from([0, 255])]);
}

get("/r01", async (_req: any, res: any) => res.json(await RtItem.all()));
get("/r02", async (_req: any, res: any) => {
  const model = await RtItem.findById(1);
  return res.json({ user: model, meta: { owner: model } });
});
get("/r03", async (_req: any, res: any) => res.json([await db!.fetch("SELECT id, name FROM rt_items ORDER BY id")]));
get("/r04", (_req: any, res: any) => res.json({
  x: { toResponseData: () => ({ when: new Date(Date.UTC(2026, 11, 8, 10, 0, 0)) }) },
}));
get("/t08/model", async () => await RtItem.findById(1));
get("/t08/tojson", async (_req: any, res: any) => res.text((await RtItem.findById(1))!.toJson()));

// ── one buffered builder ──────────────────────────────────────────────────────
class RtAfterHook {
  static afterStamp(req: any, res: any): [any, any] {
    res.header("X-After", "1");
    res.status(202);
    return [req, res];
  }
}
get("/b01", (_req: any, res: any) => res.json({ a: 1 })).middleware(RtAfterHook as never);
get("/b02", (_req: any, res: any) => {
  res.header("content-type", "text/plain");
  res.header("Content-Type", "text/csv");
  return res.text("x");
});
get("/b03", (_req: any, res: any) => { res.cookie("a", "1"); res.cookie("b", "2"); return "x"; });

// ── bodyless finalisation ─────────────────────────────────────────────────────
get("/n01", () => ({ a: 1 }));
get("/n02/{code}", (req: any, res: any) => res.status(Number(req.params.code)).json({ a: 1 }));
get("/n03", (_req: any, res: any) => { res.status(304); res.header("ETag", '"v1"'); return res.json({ a: 1 }); });

// ── redirects ─────────────────────────────────────────────────────────────────
get("/d01/{code}", (req: any, res: any) => res.redirect("/x", Number(req.params.code)));
get("/d02/{code}", (req: any, res: any) => attempt(res, () => res.redirect("/x", Number(req.params.code))));
get("/d03", (_req: any, res: any) => res.redirect("/café?q=é"));
get("/d04/space", (_req: any, res: any) => attempt(res, () => res.redirect(" /x")));
get("/d04/empty", (_req: any, res: any) => attempt(res, () => res.redirect("")));
get("/d05", (_req: any, res: any) => { res.cookie("s", "1"); return res.redirect("/x"); });

// ── files ─────────────────────────────────────────────────────────────────────
get("/f01", (_req: any, res: any) => res.file(join(ROOT, "files")));
get("/f02", (_req: any, res: any) => res.file(join(ROOT, "files", "missing.txt")));
get("/f03", (_req: any, res: any) => res.file(process.env.RT_FIFO ?? join(ROOT, "files")));
get("/f04", (_req: any, res: any) => res.file("downloads/../secret.env"));
get("/f05", (_req: any, res: any) => res.file(process.env.RT_LINK!, undefined, undefined, undefined, undefined, join(ROOT, "public")));
get("/f05/inside", (_req: any, res: any) => res.file("inside.txt", { root: join(ROOT, "public") }));
get("/f06", (_req: any, res: any) => res.file(join(OUTSIDE, "outside.txt")));
get("/f07", (_req: any, res: any) => res.file(join(ROOT, "big.bin")));
let memBase = 0;
let memPeak = 0;
let sampler: ReturnType<typeof setInterval> | null = null;
get("/f07/mark", (_req: any, res: any) => {
  if (sampler) clearInterval(sampler);
  memBase = process.memoryUsage().rss;
  memPeak = memBase;
  sampler = setInterval(() => { memPeak = Math.max(memPeak, process.memoryUsage().rss); }, 5);
  return res.json({ base: memBase });
});
get("/f07/peak", (_req: any, res: any) => {
  if (sampler) clearInterval(sampler);
  sampler = null;
  memPeak = Math.max(memPeak, process.memoryUsage().rss);
  return res.json({ base: memBase, peak: memPeak });
});
get("/f08", (req: any, res: any) => res.file(join(ROOT, "mime", String(req.query.name))));
get("/f09", (_req: any, res: any) => res.file(join(ROOT, "mime", "data.qqq")));
get("/f10", (_req: any, res: any) => res.file("dir/report.csv", { download: true }));
get("/f11", (_req: any, res: any) => res.file(join(ROOT, "dir", "report.csv"), { download: true, filename: "résumé.pdf" }));
get("/f12/separator", (_req: any, res: any) =>
  attempt(res, () => res.file(join(ROOT, "dir", "report.csv"), { download: true, filename: "a/b.pdf" })));
get("/f12/control", (_req: any, res: any) =>
  attempt(res, () => res.file(join(ROOT, "dir", "report.csv"), { download: true, filename: "a\r\nb.pdf" })));
get("/f13", (_req: any, res: any) => res.file(join(ROOT, "ten.txt")));

// ── the canonical surface ─────────────────────────────────────────────────────
const NEUTRAL = ["status", "header", "add_header", "cookie", "json", "html", "text", "xml", "binary", "error", "redirect", "file", "send", "render", "stream"];
const camel = (name: string): string => name.replace(/_(\w)/g, (_m, c: string) => c.toUpperCase());
get("/s01", (_req: any, res: any) => res.json({ has: NEUTRAL.filter((name) => typeof res[camel(name)] === "function") }));
get("/s02", (_req: any, res: any) => {
  const source = String(res.file);
  const params = source.slice(source.indexOf("(") + 1, source.indexOf(")")).split(",").map((p) => p.trim().split(/[\s:=?]/)[0]);
  return res.json({ parameters: params });
});
get("/s03", (_req: any, res: any) => res.json({ csv: typeof res.csv, addCorsHeaders: typeof res.addCorsHeaders }));

// No route of its own on /ready: that path is the framework's readiness probe
// (ADR-0046), which the suite polls to know this server is up.

await startServer({ port: PORT, host: "127.0.0.1", routesDir: join(ROOT, "src", "routes") } as never);
