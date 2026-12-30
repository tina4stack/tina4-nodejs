/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

// tina4: ADR-0124 - shapes are declared, optional per route, never read from type hints.
/**
 * Shapes - outside data checked and converted (feature 143).
 *
 * A shape is a model with no table. Its `static fields` take the ORM's own field
 * definitions, plus `ShapeField` for a nested shape and `ListField` for a list:
 *
 *   import { Shape, ShapeField, ListField } from "tina4-nodejs/shapes";
 *
 *   class LineIn extends Shape {
 *     static fields = {
 *       product: { type: "string", required: true },
 *       quantity: { type: "integer", required: true, min: 1 },
 *     };
 *   }
 *
 *   class OrderIn extends Shape {
 *     static fields = {
 *       customer: { type: "string", required: true, maxLength: 80 },
 *       lines: new ListField(LineIn, { required: true }),
 *     };
 *   }
 *
 *   const order = OrderIn.read({ customer: "Ada", lines: [{ product: "tea", quantity: "2" }] });
 *   order.lines[0].quantity;   // 2, a whole number
 *   order.toDict();            // plain objects and lists
 *
 * `read` returns an instance of the shape with every declared field converted,
 * or throws `ShapeError`, whose `problems` lists every problem found as
 * `{ field: "lines[0].quantity", message: "lines[0].quantity must be an integer" }`.
 *
 * On a route, `.accepts(OrderIn)` (or `export const accepts = OrderIn` in a route
 * file) runs the same read just before the handler. Bad data gets the
 * VALIDATION_FAILED 400 envelope with the problems under `errors` and the
 * handler never runs; good data is `request.data`, beside `request.body`, which
 * still holds what was sent.
 *
 * This module is not part of the core barrel, so an app that declares no shape
 * never loads it. The router and the server know a shape only by its brand.
 */
import { SHAPE_BRAND, fieldsOf, type CompiledField, type ShapeClass, type ShapeFields } from "./fields.js";
import { isPlainObject, readObject, tooDeep, type ShapeProblem } from "./read.js";

export { toDate, toNumber, toText, toWhole, toYesNo, WHOLE_MAX } from "./convert.js";
export type { Converted } from "./convert.js";
export { ListField, SHAPE_BRAND, ShapeField, isShape } from "./fields.js";
export type {
  CompiledField, Kind, ShapeClass, ShapeFieldDefinition, ShapeFields, ShapeScalarDefinition, ShapeScalarType,
} from "./fields.js";
export type { ShapeProblem } from "./read.js";

/** Data nested deeper than this is refused before any field is read. */
export const MAX_DEPTH = 32;

/** Thrown by `Shape.read` with every problem found, in declaration order. */
export class ShapeError extends Error {
  readonly problems: ShapeProblem[];

  constructor(problems: ShapeProblem[]) {
    super(problems[0]?.message ?? "the data does not fit the shape");
    this.name = "ShapeError";
    this.problems = problems;
  }
}

/**
 * Base class for a shape. Declare `static fields`. Set `static refuseUnknown =
 * true` to report a field the shape doesn't name ("is_admin is not allowed")
 * instead of dropping it quietly. The setting belongs to this shape; shapes
 * nested in it keep their own.
 */
export class Shape {
  static readonly [SHAPE_BRAND] = true;
  static fields: ShapeFields = {};
  static refuseUnknown = false;

  /** The declared fields, read from outside data; their types are known only once read. */
  [field: string]: any;

  /** Every field this shape reads, in declaration order. Throws TypeError on a field it can't read. */
  static shapeFields(): CompiledField[] {
    return fieldsOf(this);
  }

  /**
   * Return the clean data as an instance of this shape, or throw ShapeError
   * with every problem. Data nested more than 32 levels deep is refused before
   * any field is read; a root that isn't an object is one problem on `data`.
   */
  static read<T extends ShapeClass>(this: T, data: unknown): InstanceType<T> {
    if (data !== null && typeof data === "object" && tooDeep(data, MAX_DEPTH)) {
      throw new ShapeError([{ field: "data", message: `data must be at most ${MAX_DEPTH} levels deep` }]);
    }
    if (!isPlainObject(data)) throw new ShapeError([{ field: "data", message: "data must be an object" }]);
    const problems: ShapeProblem[] = [];
    const clean = readObject(this, data, "", problems);
    if (problems.length > 0) throw new ShapeError(problems);
    return clean as InstanceType<T>;
  }

  /** The clean data as plain objects and lists (dates stay Dates). */
  toDict(): Record<string, any> {
    const out: Record<string, unknown> = {};
    for (const field of fieldsOf(this.constructor as ShapeClass)) out[field.name] = plain(this[field.name]);
    return out;
  }

  /** What `response.json()` writes for a shape: its clean data. */
  toResponseData(): Record<string, any> {
    return this.toDict();
  }
}

function plain(value: unknown): unknown {
  if (value instanceof Shape) return value.toDict();
  return Array.isArray(value) ? value.map(plain) : value;
}
