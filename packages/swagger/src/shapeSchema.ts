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

function scalarSchema(field: CompiledField): Record<string, unknown> {
  const def = field.definition as ShapeScalarDefinition;
  const schema: Record<string, unknown> = { ...SCALAR_SCHEMA[field.kind] };
  if (field.kind === "text") {
    if (typeof def.minLength === "number") schema.minLength = def.minLength;
    if (typeof def.maxLength === "number") schema.maxLength = def.maxLength;
    if (typeof def.pattern === "string") schema.pattern = def.pattern;
  }
  if (field.kind === "whole" || field.kind === "number") {
    if (typeof def.min === "number") schema.minimum = def.min;
    if (typeof def.max === "number") schema.maximum = def.max;
  }
  if (Array.isArray(def.choices)) schema.enum = def.choices;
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
  // Null-prototype, so a field called "__proto__" stays a field.
  const properties: Record<string, unknown> = Object.create(null);
  const required: string[] = [];
  for (const field of shape.shapeFields() as CompiledField[]) {
    properties[field.name] = fieldSchema(field, shapes);
    if (field.required) required.push(field.name);
  }
  const schema: Record<string, unknown> = { type: "object", properties };
  if (required.length > 0) schema.required = required;
  if (shape.refuseUnknown === true) schema.additionalProperties = false;
  return schema;
}
