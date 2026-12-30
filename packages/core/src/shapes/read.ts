/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

// tina4: ADR-0124 - reading outside data against a shape, every problem collected.
/**
 * The reader behind `Shape.read`. It walks the declared fields in order and
 * collects every problem, each with its path (`lines[0].quantity`), instead of
 * stopping at the first. A field left out takes its default or null; one sent
 * as null stays null; a field the shape doesn't name is dropped, or reported
 * when the shape sets `refuseUnknown`.
 */
import { toDate, toNumber, toText, toWhole, toYesNo, type Converted } from "./convert.js";
import { fieldsOf, type CompiledField, type Kind, type ShapeClass, type ShapeScalarDefinition } from "./fields.js";

export interface ShapeProblem {
  field: string;
  message: string;
}

const CONVERTERS: Record<Kind, (value: unknown) => Converted<unknown>> = {
  whole: toWhole, number: toNumber, yesno: toYesNo, date: toDate, text: toText,
};

// A form sends "" for an input left blank. On these kinds that is the field
// left out - its default, or "is required" (owner, 2026-12-30). Text keeps "",
// and the converters themselves (and Validator.integer) still refuse it.
const BLANK_IS_LEFT_OUT = new Set<string>(["whole", "number", "date"]);

/**
 * True when a container sits more than `limit` levels down. [] and {} are one
 * level, [[]] two. Iterative, so a hostile body can't exhaust the stack
 * measuring itself.
 */
export function tooDeep(data: object, limit: number): boolean {
  const stack: Array<[object, number]> = [[data, 1]];
  while (stack.length > 0) {
    const [value, depth] = stack.pop()!;
    if (depth > limit) return true;
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      if (child !== null && typeof child === "object") stack.push([child, depth + 1]);
    }
  }
  return false;
}

/** An object that isn't a list. A form body's null-prototype object counts. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fresh(value: unknown): unknown {
  if (typeof value === "function") return (value as () => unknown)();
  return value !== null && typeof value === "object" ? structuredClone(value) : value;
}

function join(prefix: string, name: string): string {
  return prefix ? `${prefix}.${name}` : name;
}

function problem(problems: ShapeProblem[], path: string, tail: string): void {
  problems.push({ field: path, message: `${path} ${tail}` });
}

/** True when the field counts as left out: absent, undefined, or "" on a whole number, number or date. */
function leftOut(field: CompiledField, data: Record<string, unknown>): boolean {
  const value = Object.hasOwn(data, field.name) ? data[field.name] : undefined;
  return value === undefined || (value === "" && BLANK_IS_LEFT_OUT.has(field.kind));
}

/** A field left out: its default, a fresh copy, or null - and "is required" when it has none. */
function notGiven(field: CompiledField, path: string, problems: ShapeProblem[]): unknown {
  if (field.default !== undefined && field.default !== null) return fresh(field.default);
  if (field.required) problem(problems, path, "is required");
  return null;
}

/**
 * Read one object against `shape` into a new instance of it. Its declared
 * fields come first, in order; then, on a shape that refuses them, each field
 * it doesn't name, in the order received.
 */
export function readObject(shape: ShapeClass, data: Record<string, unknown>, prefix: string, problems: ShapeProblem[]): object {
  const instance = Object.create(shape.prototype) as Record<string, unknown>;
  const fields = fieldsOf(shape);
  for (const field of fields) {
    const path = join(prefix, field.name);
    instance[field.name] = leftOut(field, data)
      ? notGiven(field, path, problems)
      : readValue(field, data[field.name], path, problems);
  }
  if (shape.refuseUnknown) {
    const named = new Set(fields.map((field) => field.name));
    for (const key of Object.keys(data).filter((name) => !named.has(name))) {
      problem(problems, join(prefix, key), "is not allowed");
    }
  }
  return instance;
}

/** One field's value as sent: null, or converted and checked. */
function readValue(field: CompiledField, value: unknown, path: string, problems: ShapeProblem[]): unknown {
  if (value !== null) return readItem(field, value, path, problems);
  if (field.required) problem(problems, path, "is required");
  return null;
}

function readItem(field: CompiledField, value: unknown, path: string, problems: ShapeProblem[]): unknown {
  if (field.kind === "shape") {
    if (isPlainObject(value)) return readObject(field.shape!, value, path, problems);
    problem(problems, path, "must be an object");
    return null;
  }
  if (field.kind === "list") {
    if (Array.isArray(value)) return value.map((item, i) => readItem(field.of!, item, `${path}[${i}]`, problems));
    problem(problems, path, "must be a list");
    return null;
  }
  return readScalar(field, value, path, problems);
}

function readScalar(field: CompiledField, value: unknown, path: string, problems: ShapeProblem[]): unknown {
  const [ok, converted] = CONVERTERS[field.kind as Kind](value);
  if (!ok) {
    problem(problems, path, converted as string);
    return null;
  }
  for (const tail of constraintProblems(field, converted)) problem(problems, path, tail);
  return converted;
}

/**
 * The field's own rules, in the ORM's and the Validator's words (feature 19):
 * blank required text is "is required"; then lengths and the pattern on text,
 * the limits on numbers, and the choices on anything.
 */
function constraintProblems(field: CompiledField, value: unknown): string[] {
  const def = field.definition as ShapeScalarDefinition;
  if (blankRequiredText(field, value)) return ["is required"];
  const tails = typeof value === "string" ? textProblems(field, def, value)
    : typeof value === "number" ? numberProblems(def, value) : [];
  if (Array.isArray(def.choices) && !def.choices.includes(value)) tails.push(`must be one of ${JSON.stringify(def.choices)}`);
  return tails;
}

/** Required text that is only spaces, on a field with no default: the Validator's `required` rule. */
function blankRequiredText(field: CompiledField, value: unknown): boolean {
  const noDefault = field.default === undefined || field.default === null;
  return field.required && noDefault && typeof value === "string" && value.trim() === "";
}

function textProblems(field: CompiledField, def: ShapeScalarDefinition, value: string): string[] {
  const tails: string[] = [];
  // Characters are code points: four emoji are four, not eight UTF-16 units.
  const length = [...value].length;
  if (typeof def.minLength === "number" && length < def.minLength) tails.push(`must be at least ${def.minLength} characters`);
  if (typeof def.maxLength === "number" && length > def.maxLength) tails.push(`must be at most ${def.maxLength} characters`);
  if (field.regex && !field.regex.test(value)) tails.push("does not match the required format");
  return tails;
}

function numberProblems(def: ShapeScalarDefinition, value: number): string[] {
  const tails: string[] = [];
  if (typeof def.min === "number" && value < def.min) tails.push(`must be at least ${def.min}`);
  if (typeof def.max === "number" && value > def.max) tails.push(`must be at most ${def.max}`);
  return tails;
}
