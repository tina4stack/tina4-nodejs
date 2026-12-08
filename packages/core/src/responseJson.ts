/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Strict recursive JSON for responses (ADR-0050, response_types_contract.json
 * invariants strict-json-bytes, json-types-match-orm-to-json and
 * recursive-orm-and-results).
 *
 * One normaliser turns a native value into the JSON it represents, and fails
 * loud on anything JSON cannot hold, BEFORE any response state changes:
 *
 *   null, boolean, string, finite safe number   terminal
 *   bigint inside +/-(2^53-1)                   a number
 *   Date                                        ISO 8601, UTC with Z, a fraction only when non-zero
 *   Uint8Array / Buffer                         base64
 *   array (a ModelCollection too)               each item, in order
 *   plain object                                each own string key, in insertion order
 *   toResponseData() (ORM model, DatabaseResult, Point, ObjectId, the Tina4 interface), toDict()
 *                                               the value it returns, normalised again
 *   a MongoDB driver value (_bsontype)          see normaliseBson
 *   anything else                               ResponseSerializationError
 *
 * NaN, either infinity, an integer outside +/-(2^53-1), undefined (as the whole
 * value or an array element; an object property holding undefined is an absent
 * key and is left out), a function,
 * a symbol, a symbol-keyed property, a Map, a Set, a class instance with no
 * protocol and a cycle (direct or indirect) all raise. Nothing is stringified:
 * JSON.stringify's own conversions (NaN to null, undefined dropped, a Set to
 * {}) are exactly the silent changes this refuses.
 *
 * BaseModel.toJson() and DatabaseResult.toJson() serialise through this same
 * function, so a model gives one answer whether it is returned whole or
 * serialised by hand.
 */

/** The interoperable integer range: a JavaScript client reads larger integers wrongly. */
const SAFE = Number.MAX_SAFE_INTEGER;
const SAFE_BIG = BigInt(SAFE);
/** Deeper than this is refused rather than risking the call stack. */
const MAX_DEPTH = 512;
/** A path names its position, bounded so a hostile key cannot flood a log line. */
const MAX_KEY = 64;
const MAX_PATH = 256;

/**
 * A value JSON cannot represent. `path` names its position ("$.users[2].balance")
 * and the message names the kind of value, never the value itself, so the log
 * line that carries it cannot leak what the application was serialising.
 */
export class ResponseSerializationError extends TypeError {
  readonly path: string;

  constructor(path: string, what: string) {
    super(`Cannot serialise ${what} at ${path} as JSON`);
    this.name = "ResponseSerializationError";
    this.path = path;
  }
}

/** A key appended to a path: `.name` for an identifier, `["..."]` otherwise. */
function childPath(path: string, key: string): string {
  if (path.length >= MAX_PATH) return path;
  const short = key.length > MAX_KEY ? `${key.slice(0, MAX_KEY)}...` : key;
  const next = /^[A-Za-z_$][\w$]*$/.test(short) ? `${path}.${short}` : `${path}[${JSON.stringify(short)}]`;
  return next.length > MAX_PATH ? `${next.slice(0, MAX_PATH)}...` : next;
}

function indexPath(path: string, index: number): string {
  return path.length >= MAX_PATH ? path : `${path}[${index}]`;
}

/**
 * A Date as ISO 8601 (ADR-0050 amendment 2026-12-08): a JavaScript Date always
 * carries a zone, so it is the UTC instant with Z, and the fraction appears only
 * when it is non-zero, trailing zeros trimmed (.25Z, never .250Z or .000Z).
 */
export function isoInstant(date: Date): string {
  return date.toISOString().replace(/\.(\d+)Z$/, (_m, fraction: string) => {
    const trimmed = fraction.replace(/0+$/, "");
    return trimmed ? `.${trimmed}Z` : "Z";
  });
}

function typeName(value: object): string {
  const ctor = (value as { constructor?: { name?: unknown } }).constructor;
  return typeof ctor?.name === "string" && ctor.name ? ctor.name : "object";
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

type Protocol = { toResponseData?: () => unknown; toDict?: () => unknown };

const INTEGER_RANGE = "an integer outside +/-(2^53-1)";
/** The typeof values JSON has no representation for at all. */
const REFUSED_PRIMITIVES: Readonly<Record<string, string>> = { undefined: "undefined", function: "a function", symbol: "a symbol" };

function normalise(value: unknown, path: string, ancestors: Set<object>): unknown {
  if (typeof value === "object") return value === null ? null : normaliseObject(value, path, ancestors);
  return normalisePrimitive(value, path);
}

function normalisePrimitive(value: unknown, path: string): unknown {
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return finiteSafeNumber(value, path);
  if (typeof value === "bigint") {
    if (value > SAFE_BIG || value < -SAFE_BIG) throw new ResponseSerializationError(path, INTEGER_RANGE);
    return Number(value);
  }
  throw new ResponseSerializationError(path, REFUSED_PRIMITIVES[typeof value] ?? typeof value);
}

function finiteSafeNumber(value: number, path: string): number {
  if (!Number.isFinite(value)) throw new ResponseSerializationError(path, "a non-finite number");
  if (Number.isInteger(value) && Math.abs(value) > SAFE) throw new ResponseSerializationError(path, INTEGER_RANGE);
  return value;
}

function normaliseObject(object: object, path: string, ancestors: Set<object>): unknown {
  if (object instanceof Date) {
    if (Number.isNaN(object.getTime())) throw new ResponseSerializationError(path, "an invalid Date");
    return isoInstant(object);
  }
  if (object instanceof Uint8Array) {
    return Buffer.from(object.buffer, object.byteOffset, object.byteLength).toString("base64");
  }
  if (ancestors.has(object)) throw new ResponseSerializationError(path, "a cycle");
  if (ancestors.size >= MAX_DEPTH) throw new ResponseSerializationError(path, "a value nested too deeply");
  ancestors.add(object);
  try {
    return normaliseContainer(object, path, ancestors);
  } finally {
    ancestors.delete(object);
  }
}

function normaliseContainer(object: object, path: string, ancestors: Set<object>): unknown {
  if (Array.isArray(object)) {
    const out: unknown[] = new Array(object.length);
    for (let i = 0; i < object.length; i++) out[i] = normalise(object[i], indexPath(path, i), ancestors);
    return out;
  }
  const bsonType = (object as { _bsontype?: unknown })._bsontype;
  if (typeof bsonType === "string") return normaliseBson(object, bsonType, path, ancestors);

  const protocol = object as Protocol;
  if (typeof protocol.toResponseData === "function") return normalise(protocol.toResponseData(), path, ancestors);
  if (typeof protocol.toDict === "function") return normalise(protocol.toDict(), path, ancestors);
  if (isPlainObject(object)) return normalisePlain(object as Record<string, unknown>, path, ancestors);
  throw new ResponseSerializationError(path, refusedObject(object));
}

function normalisePlain(object: Record<string, unknown>, path: string, ancestors: Set<object>): Record<string, unknown> {
  for (const key of Object.getOwnPropertySymbols(object)) {
    if (Object.prototype.propertyIsEnumerable.call(object, key)) throw new ResponseSerializationError(path, "a non-string object key");
  }
  // A null-prototype result, so a "__proto__" key stays a key.
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(object)) {
    const member = object[key];
    // A property holding undefined is how JavaScript spells an absent optional
    // field ({ error?: string }), so it is left out, as an absent key. An
    // undefined anywhere else (the whole value, an array element) has no JSON
    // meaning and raises.
    if (member === undefined) continue;
    out[key] = normalise(member, childPath(path, key), ancestors);
  }
  return out;
}

/** What to call an object JSON cannot hold, with the fix when there is one. */
function refusedObject(object: object): string {
  if (object instanceof Map) {
    for (const key of object.keys()) if (typeof key !== "string") return "a Map with a non-string key";
    return "a Map (pass Object.fromEntries(map))";
  }
  if (object instanceof Set) return "a Set (turn it into an array)";
  return `an unsupported ${typeName(object)}`;
}

type BsonValue = { toHexString?: () => string; toString(): string; valueOf(): unknown; buffer?: unknown };

/**
 * A value from the MongoDB driver (the ORM's mongodb adapter returns raw
 * documents). Recognised by its `_bsontype` brand, so core needs no import of
 * the optional driver: an ObjectId is its 24-hex string, a Decimal128 its exact
 * decimal text (a decimal is never a float, as Python's Decimal), a Long,
 * Int32 or Double the number under the same safe-range rule, a Binary its bytes
 * as base64. Any other BSON type raises.
 */
function normaliseBson(object: object, bsonType: string, path: string, ancestors: Set<object>): unknown {
  const value = object as BsonValue;
  switch (bsonType) {
    case "ObjectId":
    case "ObjectID":
      if (typeof value.toHexString === "function") return value.toHexString();
      break;
    case "Decimal128":
      return value.toString();
    case "Long":
      return normalise(BigInt(value.toString()), path, ancestors);
    case "Int32":
    case "Double":
      return normalise(Number(value.valueOf()), path, ancestors);
    case "Binary":
      if (value.buffer instanceof Uint8Array) return normalise(value.buffer, path, ancestors);
      break;
  }
  throw new ResponseSerializationError(path, `an unsupported BSON ${bsonType.slice(0, MAX_KEY)}`);
}

/**
 * The JSON-safe structure a value represents (see the module comment), or a
 * ResponseSerializationError naming where it stopped.
 */
export function toResponseData(value: unknown): unknown {
  return normalise(value, "$", new Set());
}

/**
 * The strict JSON text of a value: compact, direct Unicode, the slash not
 * escaped, insertion order kept. Throws ResponseSerializationError before
 * producing anything when the value cannot be represented.
 */
export function toResponseJson(value: unknown): string {
  return JSON.stringify(toResponseData(value));
}
