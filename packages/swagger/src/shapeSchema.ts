/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

// tina4: ADR-0124 - Swagger reads a route's shape, so nothing is written twice.
/**
 * A shape as an OpenAPI component: its fields in declaration order, nested
 * shapes as $refs to their own components, lists as arrays, the constraints as
 * their JSON Schema keywords, the required fields listed, and
 * additionalProperties false on a shape that refuses unknown fields. A default
 * is a rule of reading, so it isn't written.
 *
 * Only types are imported from the shapes module; the shape itself answers
 * shapeFields(), so the generator loads nothing new for an app with no shape.
 */
import type { CompiledField, ShapeClass, ShapeScalarDefinition } from "../../core/src/shapes/index.js";
import type { RouteShape } from "../../core/src/types.js";

const SCALAR_SCHEMA: Record<string, Record<string, unknown>> = {
  whole: { type: "integer" },
  number: { type: "number" },
  yesno: { type: "boolean" },
  date: { type: "string", format: "date-time" },
  text: { type: "string" },
};

// A field option and the JSON Schema keyword it becomes, written as declared.
// The pattern is written below, anchored.
const KEYWORDS: Array<[keyof ShapeScalarDefinition, string]> = [
  ["minLength", "minLength"],
  ["maxLength", "maxLength"],
  ["min", "minimum"],
  ["max", "maximum"],
  ["choices", "enum"],
];

function scalarSchema(field: CompiledField): Record<string, unknown> {
  const def = field.definition as ShapeScalarDefinition;
  const schema: Record<string, unknown> = { ...SCALAR_SCHEMA[field.kind] };
  for (const [option, keyword] of KEYWORDS) {
    if (def[option] !== undefined) schema[keyword] = def[option];
  }
  // JSON Schema's pattern matches anywhere; a shape matches the whole text, so
  // the declared pattern is published anchored (SHP-28).
  if (typeof def.pattern === "string") schema.pattern = `^(?:${def.pattern})$`;
  return schema;
}

/**
 * A $ref to `shape`'s component, registering it and every shape nested in it
 * in `shapes` (name -> component). A name already registered is kept.
 */
export function shapeRef(shape: RouteShape, shapes: Map<string, Record<string, unknown>>): Record<string, unknown> {
  if (!shapes.has(shape.name)) {
    shapes.set(shape.name, {});
    shapes.set(shape.name, shapeSchema(shape, shapes));
  }
  return { $ref: `#/components/schemas/${shape.name}` };
}

function fieldSchema(field: CompiledField, shapes: Map<string, Record<string, unknown>>): Record<string, unknown> {
  if (field.kind === "shape") return shapeRef(field.shape as ShapeClass as unknown as RouteShape, shapes);
  if (field.kind === "list") return { type: "array", items: fieldSchema(field.of!, shapes) };
  return scalarSchema(field);
}

function shapeSchema(shape: RouteShape, shapes: Map<string, Record<string, unknown>>): Record<string, unknown> {
  const fields = shape.shapeFields() as CompiledField[];
  // Null-prototype, so a field called "__proto__" stays a field.
  const properties: Record<string, unknown> = Object.create(null);
  for (const field of fields) properties[field.name] = fieldSchema(field, shapes);
  const schema: Record<string, unknown> = { type: "object", properties };
  const required = fields.filter((field) => field.required).map((field) => field.name);
  if (required.length > 0) schema.required = required;
  if (shape.refuseUnknown === true) schema.additionalProperties = false;
  return schema;
}
