/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

// tina4: ADR-0124 - a shape's fields: the ORM's own definitions, plus a nested shape and a list.
/**
 * What a shape's `static fields` may hold, and the one pass that works each
 * declaration out into the form the reader uses. A field a shape can't read
 * (a `json` or `point` field, or one with no type) throws a TypeError the
 * first time the shape is used or a route takes it, so no field is quietly
 * left unchecked.
 */
import type { Shape } from "./index.js";
import { wholeRegExp } from "../validator.js";

/** What the router and the server look for, so neither has to import the shapes module. */
export const SHAPE_BRAND = Symbol.for("tina4.shape");

/** A shape class: `Shape` or any class extending it. */
export type ShapeClass = typeof Shape;

/** The ORM field types a shape reads. */
export type ShapeScalarType =
  | "integer" | "foreignKey" | "number" | "numeric" | "decimal" | "boolean" | "datetime" | "string" | "text";

/**
 * One scalar field, written the way an ORM model writes it - `{ type: "integer",
 * required: true, min: 1 }` - plus `choices`, which a shape reads and a table
 * column doesn't.
 */
export interface ShapeScalarDefinition {
  // `string & {}` keeps editor completion for the types while a plain object
  // literal (whose `type` widens to string) still type-checks.
  type: ShapeScalarType | (string & {});
  required?: boolean;
  default?: unknown;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  pattern?: string;
  choices?: unknown[];
  [option: string]: unknown;
}

export type ShapeFieldDefinition = ShapeScalarDefinition | ShapeField | ListField;

/**
 * A shape's `static fields`. A shape that another extends declares its fields
 * with this type (`static fields: ShapeFields = {...}`), so TypeScript lets the
 * subclass declare different ones.
 */
export type ShapeFields = Record<string, ShapeFieldDefinition>;

/** The kinds of the conversion table. */
export type Kind = "whole" | "number" | "yesno" | "date" | "text";

/** A field as the reader uses it, worked out once per shape. */
export interface CompiledField {
  name: string;
  /** The scalar kind, or "shape" / "list". */
  kind: Kind | "shape" | "list";
  required: boolean;
  default: unknown;
  /** The nested shape, for kind "shape". */
  shape?: ShapeClass;
  /** The items, for kind "list". */
  of?: CompiledField;
  /** The definition as declared. */
  definition: ShapeFieldDefinition;
  /** The compiled `pattern`, for text. */
  regex?: RegExp;
}

/** True for `Shape` and every class extending it, from any copy of this module. */
export function isShape(value: unknown): value is ShapeClass {
  return typeof value === "function" && (value as unknown as Record<symbol, unknown>)[SHAPE_BRAND] === true;
}

function describe(value: unknown): string {
  if (typeof value === "function") return `the function ${value.name || "(anonymous)"}`;
  if (value === null || typeof value !== "object") return String(value);
  return "an object with no type";
}

/** A field holding one nested shape: `address: new ShapeField(AddressIn)`. */
export class ShapeField {
  readonly type = "shape";
  readonly shape: ShapeClass;
  readonly required: boolean;
  readonly default: undefined = undefined;

  constructor(shape: ShapeClass, options: { required?: boolean } = {}) {
    if (!isShape(shape)) throw new TypeError(`ShapeField takes a Shape class, not ${describe(shape)}`);
    this.shape = shape;
    this.required = options.required === true;
  }
}

/**
 * A field holding a list: `new ListField(LineIn)` or `new ListField({ type: "string" })`.
 * The items are a shape, a scalar field or another list. A `default` (`[]` say)
 * fills the field when it's left out, a fresh copy each time.
 */
export class ListField {
  readonly type = "list";
  readonly of: ShapeFieldDefinition;
  readonly required: boolean;
  readonly default: unknown;

  constructor(of: ShapeClass | ShapeFieldDefinition, options: { required?: boolean; default?: unknown } = {}) {
    if (isShape(of)) this.of = new ShapeField(of);
    else if (typeof (of as { type?: unknown } | null)?.type === "string") this.of = of as ShapeFieldDefinition;
    else throw new TypeError(`ListField takes a Shape class or a field, not ${describe(of)}`);
    this.required = options.required === true;
    this.default = options.default;
  }
}

const KIND_OF_TYPE: Record<ShapeScalarType, Kind> = {
  integer: "whole", foreignKey: "whole",
  number: "number", numeric: "number", decimal: "number",
  boolean: "yesno", datetime: "date", string: "text", text: "text",
};

function compileShape(name: string, definition: ShapeFieldDefinition, where: string): CompiledField {
  const { shape, required } = definition as { shape?: unknown; required?: unknown };
  if (!isShape(shape)) throw new TypeError(`${where}: a shape field takes a Shape class, not ${describe(shape)}`);
  return { name, kind: "shape", required: required === true, default: undefined, shape, definition };
}

function compileList(name: string, definition: ShapeFieldDefinition, where: string): CompiledField {
  // A plain `{ type: "list", of: LineIn }` reads the same as `new ListField(LineIn)`.
  const raw = definition as unknown as { of: ShapeClass | ShapeFieldDefinition; required?: boolean; default?: unknown };
  const list = definition instanceof ListField ? definition : new ListField(raw.of, raw);
  return {
    name, kind: "list", required: list.required, default: list.default, definition,
    of: compileField(name, list.of, `${where}'s items`),
  };
}

function compileScalar(name: string, definition: ShapeFieldDefinition, where: string): CompiledField {
  const scalar = definition as ShapeScalarDefinition;
  const type = scalar.type;
  if (!Object.hasOwn(KIND_OF_TYPE, type)) {
    throw new TypeError(
      `${where}: a "${type}" field can't be read from outside data; ` +
        "use an integer, number, boolean, datetime or string field, a ShapeField or a ListField",
    );
  }
  return {
    name, kind: KIND_OF_TYPE[type as ShapeScalarType], required: scalar.required === true, default: scalar.default,
    definition,
    // The whole text must match the pattern, not a part of it (SHP-28).
    regex: typeof scalar.pattern === "string" ? wholeRegExp(scalar.pattern) : undefined,
  };
}

/** One declared field, worked out. Throws TypeError on a field a shape can't read. */
export function compileField(name: string, definition: ShapeFieldDefinition, where: string): CompiledField {
  const type = (definition as { type?: unknown } | null)?.type;
  if (typeof type !== "string") throw new TypeError(`${where}: a field needs a type, got ${describe(definition)}`);
  if (type === "shape") return compileShape(name, definition, where);
  if (type === "list") return compileList(name, definition, where);
  return compileScalar(name, definition, where);
}

const compiled = new WeakMap<ShapeClass, CompiledField[]>();

/**
 * A shape's fields in declaration order, inherited ones first: a shape that
 * extends another keeps its fields and adds its own. An object's integer-like
 * keys ("1", "2") come first in JavaScript whatever order they were written in.
 */
export function fieldsOf(shape: ShapeClass): CompiledField[] {
  const known = compiled.get(shape);
  if (known) return known;
  const chain: ShapeClass[] = [];
  for (let c: unknown = shape; isShape(c); c = Object.getPrototypeOf(c)) chain.unshift(c);
  const merged = new Map<string, CompiledField>();
  for (const cls of chain.filter((c) => Object.hasOwn(c, "fields"))) {
    for (const [name, definition] of Object.entries(cls.fields ?? {})) {
      merged.set(name, compileField(name, definition, `${cls.name}.${name}`));
    }
  }
  const fields = [...merged.values()];
  compiled.set(shape, fields);
  return fields;
}
