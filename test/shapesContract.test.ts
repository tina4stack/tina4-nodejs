/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Shapes contract (feature 143, ADR-0124) - the Node runner.
 *
 * The answer key is tina4-documentation/plan/v3/fixtures/shapes_contract.json;
 * a byte-identical copy lives in test/fixtures/. Every case reads its input and
 * its expected answer from that file, so the four frameworks are held to the
 * same rows. The read cases are pure logic over their input. The route cases
 * boot the REAL server in a child process (test/_shapesContractApp.ts) and talk
 * to it over a real loopback socket. Nothing is mocked.
 *
 * SHP-01, "an app that declares no shape answers byte for byte as before", is
 * its own file, test/shapesNoShapeUnchanged.test.ts, because its recording was
 * made on the release before shapes, where this file can't even import.
 *
 * Run with: npx tsx test/shapesContract.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ListField, Shape, ShapeError, ShapeField, toDate, toNumber, toText, toWhole, toYesNo,
  type CompiledField, type ShapeFields, type ShapeProblem,
} from "../packages/core/src/shapes/index.ts";
import { Router } from "../packages/core/src/router.ts";
import { discoverRoutes, _resetRouteDiscovery } from "../packages/core/src/routeDiscovery.ts";
import { Validator } from "../packages/core/src/validator.ts";
import { shapeRef } from "../packages/swagger/src/shapeSchema.ts";
import { TSX_CLI, killProcessTree } from "./_portableSpawn.ts";
import { freePort } from "./freePort.ts";
import { SHAPES, OrderIn, StrictIn, RulesIn, CharsIn, PatternIn, DeepIn, FormIn, FormRequiredIn, LineIn, AddressIn, ValueWhole, ValueDate } from "./_shapesContractShapes.ts";

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "shapes_contract.json"), "utf8"));
const CASES: Record<string, any> = Object.fromEntries(
  FIXTURE.invariants.flatMap((inv: any) => inv.cases).map((c: any) => [c.id, c]),
);

let pass = 0;
let fail = 0;
/** One named check. A throw inside it is a failure with the reason, never a crash of the run. */
async function check(name: string, body: () => unknown): Promise<void> {
  try {
    const result = await body();
    if (result === true) {
      console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
      pass++;
      return;
    }
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${typeof result === "string" ? result : JSON.stringify(result)}`);
  } catch (error) {
    console.log(`  \x1b[31mFAIL\x1b[0m ${name} threw ${(error as Error)?.stack ?? String(error)}`);
  }
  fail++;
}

const json = (value: unknown) => JSON.stringify(value);
/** Equal as JSON, keys in any order (the fixture compares "key order aside"). */
function sameJson(a: unknown, b: unknown): boolean {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  return json(sort(a)) === json(sort(b));
}
/** true, or the two values side by side for the failure line. */
const expectJson = (got: unknown, want: unknown): true | string =>
  json(got) === json(want) ? true : `\n      got  ${json(got)}\n      want ${json(want)}`;

// ── The canonical form of clean data, with the native types checked ──────

function canonical(value: unknown, field?: CompiledField): unknown {
  if (value instanceof Shape) {
    const out: Record<string, unknown> = {};
    for (const f of (value.constructor as typeof Shape).shapeFields()) out[f.name] = canonical((value as any)[f.name], f);
    return out;
  }
  if (value === null) return null;
  if (field === undefined) throw new Error(`a value with no field: ${json(value)}`);
  if (field.kind === "list") {
    if (!Array.isArray(value)) throw new Error(`list came back as ${json(value)}`);
    return value.map((item) => canonical(item, field.of));
  }
  if (field.kind === "shape") {
    if (!(value instanceof field.shape!)) throw new Error(`nested shape came back as ${json(value)}`);
    return canonical(value);
  }
  return canonicalScalar(field.kind, value);
}

function canonicalScalar(kind: string, value: unknown): unknown {
  const fails = (what: string) => { throw new Error(`${kind} came back as ${what}: ${json(value)}`); };
  if (kind === "whole" && (typeof value !== "number" || !Number.isInteger(value) || Object.is(value, -0))) fails(typeof value);
  if (kind === "number" && (typeof value !== "number" || !Number.isFinite(value))) fails(typeof value);
  if (kind === "yesno" && typeof value !== "boolean") fails(typeof value);
  if (kind === "text" && typeof value !== "string") fails(typeof value);
  if (kind === "date") {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) fails(typeof value);
    return (value as Date).toISOString();
  }
  return value;
}

function readProblems(shape: typeof Shape, data: unknown): ShapeProblem[] | string {
  try {
    shape.read(data);
    return "read succeeded";
  } catch (error) {
    if (!(error instanceof ShapeError)) return `threw ${(error as Error)?.name}: ${(error as Error)?.message}`;
    return error.problems;
  }
}

/** `depth` lists inside each other, the innermost empty - built without recursion. */
function nestedLists(depth: number): unknown[] {
  let value: unknown[] = [];
  for (let i = 1; i < depth; i++) value = [value];
  return value;
}

/** A row with `clean` reads to it; a row with `problems` raises exactly them. */
function expectRow(shape: typeof Shape, data: unknown, row: { clean?: unknown; problems?: unknown }): true | string {
  if (row.problems !== undefined) return expectJson(readProblems(shape, data), row.problems);
  return expectJson(canonical(shape.read(data)), row.clean);
}

console.log("=== Shapes contract (feature 143, ADR-0124) ===\n");

// ── The fixture itself ───────────────────────────────────────────────────

const KIND_OF_TYPE: Record<string, string> = { integer: "whole", number: "number", boolean: "yesno", datetime: "date", string: "text" };
const OPTION_OF: Record<string, string> = {
  min_value: "min", max_value: "max", min_length: "minLength", max_length: "maxLength", regex: "pattern", choices: "choices",
};

function declarationProblems(name: string, spec: any): string[] {
  const shape = SHAPES[name];
  const wrong: string[] = [];
  if (shape.refuseUnknown !== (spec.refuse_unknown === true)) wrong.push(`${name}.refuseUnknown`);
  const fields = shape.shapeFields();
  if (json(fields.map((f) => f.name)) !== json(spec.fields.map((f: any) => f.name))) wrong.push(`${name} field order`);
  for (const f of spec.fields) {
    const field = fields.find((c) => c.name === f.name);
    const where = `${name}.${f.name}`;
    if (!field) { wrong.push(`${where} missing`); continue; }
    if (field.kind !== f.kind) wrong.push(`${where} kind ${field.kind}`);
    if (f.kind === "shape" && field.shape !== SHAPES[f.of]) wrong.push(`${where} shape`);
    if (f.kind === "list" && typeof f.of === "string" && field.of?.shape !== SHAPES[f.of]) wrong.push(`${where} items`);
    if (f.kind === "list" && typeof f.of === "object" && field.of?.kind !== f.of.kind) wrong.push(`${where} items kind`);
    if (field.required !== (f.required === true)) wrong.push(`${where} required`);
    if (json(field.default) !== json(f.default)) wrong.push(`${where} default`);
    for (const [option, key] of Object.entries(OPTION_OF)) {
      if (json((field.definition as any)[key]) !== json(f[option])) wrong.push(`${where} ${option}`);
    }
  }
  return wrong;
}

await check("the shapes declared here match the fixture field for field", () => {
  const wrong = Object.entries(FIXTURE.shapes).flatMap(([name, spec]) => declarationProblems(name, spec));
  return wrong.length === 0 ? true : wrong.join(", ");
});
await check("the fixture names this file as the Node suite", () => FIXTURE.planned_suites.nodejs === "test/shapesContract.test.ts");

// ── AC-4 to AC-9: reading ─────────────────────────────────────────────────

function expectCase(id: string): true | string {
  const c = CASES[id];
  return expectRow(SHAPES[c.given.shape], c.given.data, c.then);
}

await check("good data comes back with every value as its declared type", () => {
  const verdict = expectCase("SHP-04");
  if (verdict !== true) return verdict;
  const order = OrderIn.read(CASES["SHP-04"].given.data) as any;
  return order instanceof OrderIn && order.lines[0] instanceof LineIn && order.address instanceof AddressIn
    && order.lines[0].quantity === 2 && order.placed instanceof Date
    && json(order.toDict().lines[1]) === json({ product: "cake", quantity: 1, price: null, gift: false })
    && json(order.toResponseData().customer) === '"Ada"';
});
await check("several problems are all reported at once each with its place", () => expectCase("SHP-05"));
await check("a field left out takes its default", () => {
  const verdict = expectCase("SHP-06");
  if (verdict !== true) return verdict;
  // A list default is a fresh copy every read, never shared.
  const first = OrderIn.read(CASES["SHP-06"].given.data) as any;
  first.tags.push("changed");
  return json((OrderIn.read(CASES["SHP-06"].given.data) as any).tags) === "[]";
});
await check("a required field left out is a problem", () => expectCase("SHP-07"));
await check("an optional field may be null and the default never fills a null", () => expectCase("SHP-08"));
await check("a required field sent as null or blank is a problem", () => expectCase("SHP-09"));
await check("a field the shape does not name is left out and is not an error", () => {
  const verdict = expectCase("SHP-10");
  if (verdict !== true) return verdict;
  const order = OrderIn.read(CASES["SHP-10"].given.data) as any;
  return !("is_admin" in order) && !("zip" in order.address) && !("discount" in order.lines[0]);
});
await check("a shape that asks for unknown fields to be refused reports each one", () => expectCase("SHP-11"));
await check("the wrong kind of thing altogether is a problem not an exception", () => {
  for (const row of CASES["SHP-12"].given.rows) {
    const verdict = expectJson(readProblems(OrderIn, row.data), row.problems);
    if (verdict !== true) return `${json(row.data)}: ${verdict}`;
  }
  return true;
});
await check("data nested past the depth limit is refused", () => {
  for (const row of CASES["SHP-14"].given.rows) {
    const verdict = expectRow(DeepIn, { name: "x", extra: nestedLists(row.extra_list_depth) }, row);
    if (verdict !== true) return `depth ${row.extra_list_depth}: ${verdict}`;
  }
  return true;
});

function expectRows(id: string, shape: typeof Shape): true | string {
  for (const row of CASES[id].given.rows) {
    const verdict = expectRow(shape, row.data, row);
    if (verdict !== true) return `${json(row.data)}: ${verdict}`;
  }
  return true;
}

await check("an optional whole number number or date sent as empty text reads as not given", () => expectRows("SHP-26", FormIn));
await check("a required whole number number or date sent as empty text is required", () => expectRows("SHP-27", FormRequiredIn));
await check("empty text in a list of whole numbers is still refused, the rule is for a field", () => {
  class Counts extends Shape {
    static fields = { counts: new ListField({ type: "integer" }) };
  }
  return expectJson(readProblems(Counts, { counts: ["1", ""] }), [{ field: "counts[1]", message: "counts[1] must be an integer" }]);
});

// ── AC-10: the conversion table ──────────────────────────────────────────

function expectTable(id: string): true | string {
  const given = CASES[id].given;
  const shape = SHAPES[given.shape];
  const field = shape.shapeFields().find((f) => f.name === "value")!;
  if (field.kind !== given.kind) return `the value field is ${field.kind}, the table is ${given.kind}`;
  for (const row of given.accepted) {
    const got = canonical((shape.read({ value: row.in }) as any).value, field);
    if (json(got) !== json(row.out)) return `${json(row.in)} read as ${json(got)}, want ${json(row.out)}`;
  }
  for (const row of given.refused) {
    const verdict = expectJson(readProblems(shape, { value: row.in }), [{ field: "value", message: row.problem }]);
    if (verdict !== true) return `${json(row.in)}: ${verdict}`;
  }
  for (const row of given.not_given ?? []) {
    // Read as the field left out: null here, the field has no default.
    const got = canonical((shape.read({ value: row.in }) as any).value, field);
    if (got !== row.out) return `${json(row.in)} read as ${json(got)}, want ${json(row.out)}`;
  }
  return true;
}

await check("whole numbers follow the conversion table", () => expectTable("SHP-16"));
await check("numbers follow the conversion table", () => expectTable("SHP-17"));
await check("yes or no values follow the conversion table", () => expectTable("SHP-18"));
await check("dates follow the conversion table", () => expectTable("SHP-19"));
await check("text follows the conversion table", () => expectTable("SHP-20"));
await check("a ticked checkbox's on reads as yes and off is still refused", () => expectTable("SHP-25"));
await check("a length counts characters not bytes", () => expectRows("SHP-21", CharsIn));

// The same rows straight through the converters, so a converter that drifts is
// named here and not only through a shape.
const CONVERTERS: Record<string, (value: unknown) => readonly [boolean, unknown]> = {
  whole: toWhole, number: toNumber, yesno: toYesNo, date: toDate, text: toText,
};
for (const id of ["SHP-16", "SHP-17", "SHP-18", "SHP-19", "SHP-20", "SHP-25"]) {
  const given = CASES[id].given;
  await check(`${id} through the ${given.kind} converter: accepted, refused and not given rows`, () => {
    const convert = CONVERTERS[given.kind];
    for (const row of given.accepted) {
      const [ok, value] = convert(row.in);
      if (!ok || json(canonicalScalar(given.kind, value)) !== json(row.out)) return `${json(row.in)} -> ${json([ok, value])}`;
    }
    for (const row of given.refused) {
      const want = [false, row.problem.replace(/^value /, "")];
      if (json(convert(row.in)) !== json(want)) return `${json(row.in)} -> ${json(convert(row.in))}`;
    }
    // Empty text is a rule of reading a field (SHP-26), not of the table.
    for (const row of given.not_given ?? []) {
      const want = [false, row.converter_refuses.replace(/^value /, "")];
      if (json(convert(row.in)) !== json(want)) return `${json(row.in)} -> ${json(convert(row.in))}`;
    }
    return true;
  });
}
await check("the fixture's tables cover exactly the five converters", () => {
  const kinds = ["SHP-16", "SHP-17", "SHP-18", "SHP-19", "SHP-20"].map((id) => CASES[id].given.kind).sort();
  return json(kinds) === json(Object.keys(CONVERTERS).sort());
});
await check("text of a thousand digits is refused with the range words, never Infinity", () =>
  expectJson(readProblems(ValueWhole, { value: "9".repeat(1000) }), [{ field: "value", message: "value must be at most 9007199254740991" }]) === true
  && expectJson(readProblems(ValueWhole, { value: `-${"9".repeat(1000)}` }), [{ field: "value", message: "value must be at least -9007199254740991" }]) === true);
await check("-0 reads as the whole number 0, with no sign", () => {
  const value = (ValueWhole.read({ value: "-0" }) as any).value;
  return Object.is(value, 0) && Object.is((ValueWhole.read({ value: -0 }) as any).value, 0);
});
await check("a date whose offset reaches before year one is refused, not thrown", () =>
  expectJson(readProblems(ValueDate, { value: "0001-01-01T00:30:00+01:00" }), [{ field: "value", message: "value must be a valid date" }]));
await check("a date whose offset reaches past year 9999 is refused", () =>
  expectJson(readProblems(ValueDate, { value: "9999-12-31T23:30:00-01:00" }), [{ field: "value", message: "value must be a valid date" }]));
await check("a century is a leap year only every 400 years", () =>
  expectJson(readProblems(ValueDate, { value: "2100-02-29" }), [{ field: "value", message: "value must be a valid date" }]) === true
  && (ValueDate.read({ value: "2000-02-29" }) as any).value.toISOString() === "2000-02-29T00:00:00.000Z");
await check("an offset that crosses into a leap day lands on the right day", () =>
  (ValueDate.read({ value: "2028-03-01T00:30+01:00" }) as any).value.toISOString() === "2028-02-29T23:30:00.000Z"
  && (ValueDate.read({ value: "2027-03-01T00:30+01:00" }) as any).value.toISOString() === "2027-02-28T23:30:00.000Z");

// ── AC-11: the Validator's words ─────────────────────────────────────────

const VALIDATOR_RULES: Record<string, (v: Validator) => Validator> = {
  "min_length(code, 3)": (v) => v.minLength("code", 3),
  "max_length(code, 5)": (v) => v.maxLength("code", 5),
  "regex(code, ^[A-Z]+$)": (v) => v.regex("code", "^[A-Z]+$"),
  "min(size, 1)": (v) => v.min("size", 1),
  "max(size, 10)": (v) => v.max("size", 10),
  "integer(size)": (v) => v.integer("size"),
  "in_list(colour, [red, green])": (v) => v.inList("colour", ["red", "green"]),
};

await check("problem messages use the validator's existing words", () => {
  for (const row of CASES["SHP-22"].given.rows) {
    const verdict = expectJson(readProblems(RulesIn, row.data), row.problems);
    if (verdict !== true) return `${json(row.data)}: ${verdict}`;
    if (row.validator !== undefined) {
      const said = VALIDATOR_RULES[row.validator](new Validator(row.data)).errors().map((e) => e.message);
      if (json(said) !== json(row.problems.map((p: ShapeProblem) => p.message))) return `${row.validator} said ${json(said)}`;
    }
  }
  return true;
});

await check("a pattern matches the whole text not a part of it", () => {
  const verdict = expectRows("SHP-28", PatternIn);
  if (verdict !== true) return verdict;
  const rows = CASES["SHP-28"].given.rows;
  for (const row of rows) {
    if (row.validator !== "regex(code, AB|CD)") return `unexpected validator ${row.validator}`;
    const said = new Validator(row.data).regex("code", "AB|CD").errors().map((e) => e.message);
    const want = (row.problems ?? []).map((p: ShapeProblem) => p.message);
    if (json(said) !== json(want)) return `${json(row.data)}: the Validator said ${json(said)}`;
  }
  if (rows.length !== 6) return `${rows.length} rows`;
  // Swagger publishes the pattern anchored, ^(?:AB|CD)$.
  const components = new Map<string, Record<string, unknown>>();
  shapeRef(PatternIn, components);
  const got = components.get("PatternIn");
  return sameJson(got, CASES["SHP-28"].then.swagger_component) ? true : `swagger component ${json(got)}`;
});

// ── Declaring a shape ────────────────────────────────────────────────────

function throwsType(body: () => unknown, words: string): true | string {
  try {
    body();
    return "did not throw";
  } catch (error) {
    return error instanceof TypeError && (error as Error).message.includes(words) ? true : `threw ${(error as Error).message}`;
  }
}

await check("a field kind a shape cannot read is refused when the shape is first used", () => {
  for (const type of ["json", "point", "blob"]) {
    const Bad = class extends Shape { static fields = { payload: { type } }; };
    const verdict = throwsType(() => Bad.read({}), "can't be read from outside data");
    if (verdict !== true) return `${type}: ${verdict}`;
  }
  const list = throwsType(() => new ListField(Object as never), "ListField takes a Shape class or a field");
  return list !== true ? `ListField: ${list}` : throwsType(() => new ShapeField({} as never), "ShapeField takes a Shape class");
});
await check("a route refuses anything but a Shape class, and a shape it can't read, when it is registered", () => {
  const router = new Router();
  const Bad = class extends Shape { static fields = { payload: { type: "json" } }; };
  const notAShape = class { static read() { return {}; } };
  for (const [what, value, words] of [["a plain class", notAShape, "accepts() takes a Shape class"],
    ["null", null, "accepts() takes a Shape class"], ["a json field", Bad, "can't be read from outside data"]] as const) {
    const verdict = throwsType(() => router.post("/x", () => undefined).accepts(value), words);
    if (verdict !== true) return `${what}: ${verdict}`;
    const raw = throwsType(() => router.addRoute({ method: "POST", pattern: "/y", handler: () => undefined, accepts: value as never }), words);
    if (raw !== true) return `${what} (addRoute): ${raw}`;
  }
  return true;
});
await check("a route file whose accepts export is not a shape fails to load", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shapes-node-discover-"));
  try {
    mkdirSync(join(dir, "bad"), { recursive: true });
    writeFileSync(join(dir, "bad", "post.ts"), "export const accepts = 5;\nexport default async function (_req: any, res: any) { return res.json({}); }\n");
    _resetRouteDiscovery();
    // A file that fails to load leaves a marker under the working directory's
    // data/.broken, so the pass runs from the scratch directory.
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await discoverRoutes(dir, { strict: true });
      return "the boot pass loaded it";
    } catch (error) {
      return (error as Error).name === "DiscoveryError" && String((error as Error).message).includes("accepts() takes a Shape class")
        ? true : `threw ${(error as Error).message}`;
    } finally {
      process.chdir(cwd);
    }
  } finally {
    _resetRouteDiscovery();
    rmSync(dir, { recursive: true, force: true });
  }
});
await check("a shape inherits the fields of the shape it extends", () => {
  class Named extends Shape { static fields: ShapeFields = { name: { type: "string", required: true } }; }
  class Person extends Named { static fields = { age: { type: "integer" } }; }
  return json(Person.shapeFields().map((f) => f.name)) === json(["name", "age"])
    && json(canonical(Person.read({ name: "Ada", age: "36" }))) === json({ name: "Ada", age: 36 })
    && json(Named.shapeFields().map((f) => f.name)) === json(["name"]);
});
await check("refuseUnknown belongs to the shape that sets it", () =>
  StrictIn.refuseUnknown === true && AddressIn.refuseUnknown === false && OrderIn.refuseUnknown === false);

await check("the swagger schema of a shape registers it and every shape nested in it, once", () => {
  const shapes = new Map<string, Record<string, unknown>>();
  const ref = shapeRef(OrderIn, shapes);
  shapeRef(StrictIn, shapes);
  const want = CASES["SHP-24"].then.components;
  if (json(ref) !== json({ $ref: "#/components/schemas/OrderIn" })) return json(ref);
  if (json([...shapes.keys()].sort()) !== json(Object.keys(want).sort())) return json([...shapes.keys()]);
  for (const [name, schema] of shapes) {
    if (!sameJson(schema, want[name])) return `${name}: ${json(schema)}`;
  }
  return true;
});

// ── AC-2, AC-3, AC-8, AC-9, AC-12, AC-13: over a real server ─────────────

interface Wire { status: number; text: string; json: () => any }

function send(port: number, method: string, path: string, request: any = {}, headers: Record<string, string> = {}): Promise<Wire> {
  const sent: Record<string, string> = { Accept: "application/json", ...headers };
  let body: Buffer | undefined;
  if ("json" in request) {
    body = Buffer.from(JSON.stringify(request.json));
    sent["Content-Type"] = "application/json";
  } else if ("raw" in request) {
    body = Buffer.from(request.raw);
    sent["Content-Type"] = request.content_type;
  } else if ("nested_list_depth" in request) {
    body = Buffer.from("[".repeat(request.nested_list_depth) + "]".repeat(request.nested_list_depth));
    sent["Content-Type"] = "application/json";
  }
  if (body !== undefined) sent["Content-Length"] = String(body.length);
  return new Promise((resolve) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: sent, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, text, json: () => JSON.parse(text) });
      });
    });
    req.setTimeout(60_000, () => req.destroy(new Error("no answer")));
    req.on("error", (e) => resolve({ status: -1, text: String(e), json: () => null }));
    req.end(body);
  });
}

const sleep = (ms: number) => new Promise((settle) => setTimeout(settle, ms));
const scratch = mkdtempSync(join(tmpdir(), "shapes-node-contract-"));
mkdirSync(join(scratch, "src", "routes", "shapes", "discovered"), { recursive: true });
writeFileSync(join(scratch, "package.json"), '{"type":"module"}');
const here = (file: string) => pathToFileURL(join(import.meta.dirname, file)).href;
writeFileSync(join(scratch, "src", "routes", "shapes", "discovered", "post.ts"), [
  `import { OrderIn } from ${json(here("_shapesContractShapes.ts"))};`,
  `import { canonicalData, CALLS } from ${json(here("_shapesContractHandlers.ts"))};`,
  "export const accepts = OrderIn;",
  "export const noAuth = true;",
  "export default async function (req: any, res: any) {",
  "  CALLS.n += 1;",
  "  return res.json({ body: req.body ?? null, data: canonicalData(req.data) });",
  "}",
  "",
].join("\n"));

const port = await freePort();
const logPath = join(scratch, "server.log");
const fd = openSync(logPath, "w");
const child: ChildProcess = spawn(process.execPath, [TSX_CLI, join(import.meta.dirname, "_shapesContractApp.ts")], {
  cwd: scratch, detached: process.platform !== "win32", stdio: ["ignore", fd, fd],
  env: {
    ...process.env, PORT: String(port), TINA4_OVERRIDE_CLIENT: "true", TINA4_NO_BROWSER: "true", TINA4_NO_AI_PORT: "true",
    TINA4_AUTO_MIGRATE: "false", TINA4_DEBUG: "false", TINA4_SWAGGER_ENABLED: "true",
    TINA4_SECRET: "tina4-nodejs-shapes-contract-secret-0123456789abcdef",
  },
});
closeSync(fd);
const serverLog = () => readFileSync(logPath, "utf8");
const deadline = Date.now() + 90_000;
while (Date.now() < deadline && child.exitCode === null && !serverLog().includes("shapes-contract-app: serving")) await sleep(100);

const calls = async (): Promise<number> => (await send(port, "GET", "/shapes/calls")).json().calls;

try {
  await check("the app with shaped routes boots", () => child.exitCode === null && serverLog().includes("serving") ? true : serverLog().slice(-1500));

  await check("a route with a shape is checked and the route beside it without one is not", async () => {
    const c = CASES["SHP-02"];
    const shaped = await send(port, "POST", "/shapes/orders", c.given.request);
    if (shaped.status !== c.then["/shapes/orders"].status || shaped.json().code !== c.then["/shapes/orders"].code) return `${shaped.status} ${shaped.text}`;
    const plain = await send(port, "POST", "/shapes/plain", c.given.request);
    return plain.status === c.then["/shapes/plain"].status ? expectJson(plain.json(), c.then["/shapes/plain"].json_body) : `${plain.status} ${plain.text}`;
  });

  await check("the request body still holds what was sent and the clean data sits beside it", async () => {
    const c = CASES["SHP-03"];
    const before = await calls();
    const got = await send(port, "POST", "/shapes/orders", c.given.request);
    if (got.status !== c.then.status) return `${got.status} ${got.text}`;
    const verdict = expectJson(got.json(), c.then.json_body);
    return verdict !== true ? verdict : (await calls()) - before === c.then.calls_added;
  });

  await check("bad data on a route gets the validation envelope and the handler is not called", async () => {
    const c = CASES["SHP-23"];
    const before = await calls();
    const got = await send(port, "POST", "/shapes/orders", c.given.request);
    if (got.status !== c.then.status) return `${got.status} ${got.text}`;
    const verdict = expectJson(got.json(), c.then.json_body);
    if (verdict !== true) return verdict;
    // Byte order too: the envelope's keys come in the order the Validator idiom sends.
    if (json(Object.keys(got.json())) !== json(["error", "code", "message", "status", "errors"])) return got.text;
    return (await calls()) - before === c.then.calls_added;
  });

  await check("an empty malformed or wrong kind of body on a route is a 400 not a 500", async () => {
    const c = CASES["SHP-13"];
    const then = c.then.each_row;
    for (const row of c.given.rows) {
      const before = await calls();
      const got = await send(port, "POST", "/shapes/orders", row.request);
      if (got.status !== then.status) return `${json(row.request)}: ${got.status} ${got.text}`;
      const verdict = expectJson(got.json(), then.json_body);
      if (verdict !== true) return `${json(row.request)}: ${verdict}`;
      if ((await calls()) - before !== then.calls_added) return `${json(row.request)}: the handler ran`;
    }
    return true;
  });

  await check("a hostile deeply nested body on a route is a 400 not a 500", async () => {
    const c = CASES["SHP-15"];
    const then = c.then.each_row;
    for (const row of c.given.rows) {
      const before = await calls();
      const got = await send(port, "POST", "/shapes/orders", row.request);
      if (got.status !== then.status || got.json()?.code !== then.code) return `${json(row.request)}: ${got.status} ${got.text.slice(0, 300)}`;
      if ((await calls()) - before !== then.calls_added) return `${json(row.request)}: the handler ran`;
      if ((await send(port, "GET", "/shapes/calls")).status !== 200) return "the server stopped answering";
    }
    return true;
  });

  for (const path of ["/shapes/option", "/shapes/discovered"]) {
    await check(`${path === "/shapes/option" ? "the raw route definition's accepts" : "a route file's export const accepts"} checks the route the same way`, async () => {
      const before = await calls();
      const bad = await send(port, "POST", path, { json: { customer: "Ada" } });
      const refused = expectJson(bad.status === 400 ? bad.json().errors : bad.text, [{ field: "lines", message: "lines is required" }]);
      if (refused !== true) return refused;
      if ((await calls()) !== before) return "the handler ran on bad data";
      const good = await send(port, "POST", path, { json: { customer: "Ada", lines: [{ product: "t", quantity: "1" }] } });
      return good.status === 200 && good.json().data.lines[0].quantity === 1 ? true : `${good.status} ${good.text}`;
    });
  }

  await check("the shape is read after the auth gate: no token and bad data is a 401, never the shape's 400", async () => {
    const before = await calls();
    const got = await send(port, "POST", "/shapes/secured", { json: { lines: "none" } });
    return got.status === 401 && !got.text.includes("VALIDATION_FAILED") && (await calls()) === before ? true : `${got.status} ${got.text}`;
  });

  await check("the shape is read after the route's middleware: a middleware that answers first wins", async () => {
    const denied = await send(port, "POST", "/shapes/guarded", { json: { lines: "none" } }, { "X-Deny": "yes" });
    if (denied.status !== 403 || denied.text !== '{"denied":true}') return `${denied.status} ${denied.text}`;
    const checked = await send(port, "POST", "/shapes/guarded", { json: { lines: "none" } });
    return checked.status === 400 && checked.json().code === "VALIDATION_FAILED" ? true : `${checked.status} ${checked.text}`;
  });

  await check("a form post reads the way a form sends it", async () => {
    const got = await send(port, "POST", "/shapes/orders", {
      raw: "customer=Ada&lines[][product]=tea&lines[][quantity]=2&lines[][gift]=on&priority=",
      content_type: "application/x-www-form-urlencoded",
    });
    if (got.status !== 200) return `${got.status} ${got.text}`;
    const data = got.json().data;
    return data.lines[0].quantity === 2 && data.lines[0].gift === true && data.priority === 3 ? true : got.text;
  });

  await check("swagger shows the shape as the request body with nothing more written", async () => {
    const then = CASES["SHP-24"].then;
    const got = await send(port, "GET", "/swagger/openapi.json");
    if (got.status !== 200) return `${got.status} ${got.text.slice(0, 300)}`;
    const spec = got.json();
    for (const [path, expected] of Object.entries(then.request_bodies)) {
      if (!sameJson(spec.paths[path]?.post?.requestBody, expected)) return `${path}: ${json(spec.paths[path]?.post?.requestBody)}`;
    }
    for (const [name, expected] of Object.entries(then.components) as Array<[string, any]>) {
      const component = spec.components?.schemas?.[name];
      if (!sameJson(component, expected)) return `${name}: ${json(component)}`;
      // The required list in declaration order, not just the same members.
      if (json(component.required) !== json(expected.required)) return `${name} required: ${json(component.required)}`;
    }
    // A schema the route names itself still wins over its shape.
    const documented = spec.paths["/shapes/documented"]?.post?.requestBody;
    if (documented?.content?.["application/json"]?.schema?.$ref !== "#/components/schemas/OrderDoc") return `documented: ${json(documented)}`;
    // The route without a shape gets no request body from a shape.
    return spec.paths["/shapes/plain"]?.post?.requestBody === undefined ? true : json(spec.paths["/shapes/plain"].post.requestBody);
  });
} finally {
  if (child.pid && child.exitCode === null) {
    try { killProcessTree(child.pid); } catch { /* already gone */ }
  }
  await sleep(200);
  try { rmSync(scratch, { recursive: true, force: true }); } catch { /* a Windows handle may linger */ }
}

console.log(`\n  Results: ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
