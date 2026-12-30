/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Tina4 Validator — Request body validation.
 *
 * Usage:
 *   import { Validator } from "@tina4/core";
 *
 *   const validator = new Validator(req.body as Record<string, unknown>);
 *   validator.required("name", "email");
 *   validator.email("email");
 *   validator.minLength("name", 2);
 *   validator.maxLength("name", 100);
 *   validator.integer("age");
 *   validator.min("age", 0);
 *   validator.max("age", 150);
 *   validator.inList("role", ["admin", "user", "guest"]);
 *   validator.regex("phone", /^\+?[\d\s\-]+$/);
 *
 *   if (!validator.isValid()) {
 *     return res.error("VALIDATION_FAILED", validator.errors()[0].message, 400);
 *   }
 */

export interface ValidationError {
  field: string;
  message: string;
}

const EMAIL_REGEX = /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/;

// tina4: ADR-0124 - what counts as a whole number, the shapes conversion table's
// first row (shapes_contract.json, SHP-16). It lives here, not in the shapes
// module, so the core barrel that loads the Validator loads no new module; the
// shapes converter imports it from here.

/** The largest whole number JavaScript holds exactly. Past it no framework accepts one. */
export const WHOLE_MAX = 9007199254740991;
const WHOLE_TEXT = /^[+-]?[0-9]+$/;

/** A converter's answer: the value, or the problem's words after the field name. */
export type Converted<T> = readonly [true, T] | readonly [false, string];

function wholeInRange(n: number): Converted<number> {
  if (n > WHOLE_MAX) return [false, `must be at most ${WHOLE_MAX}`];
  if (n < -WHOLE_MAX) return [false, `must be at least ${-WHOLE_MAX}`];
  // -0 is 0: a whole number has no sign at zero.
  return [true, n === 0 ? 0 : n];
}

/**
 * Text of plain decimal digits. Number() can't hold "9007199254740993" exactly,
 * but it rounds every digit string past 9007199254740991 to 2^53 or more (and a
 * thousand digits to Infinity), never below, so the range check on the rounded
 * value refuses exactly the strings past the limit, and every string within it
 * converts exactly.
 */
function wholeText(text: string): Converted<number> {
  if (!WHOLE_TEXT.test(text)) return [false, "must be an integer"];
  return wholeInRange(Number(text));
}

/**
 * A whole JSON number, or plain decimal digits with an optional sign, held to
 * +/-9007199254740991. A JSON 1.0 or 1e3 reaches JavaScript as 1 or 1000, so a
 * number is judged by its value; 1.5, true, "0x1A", "1_000", "1e3", " 12" and
 * a list are refused.
 */
export function toWhole(value: unknown): Converted<number> {
  if (typeof value === "string") return wholeText(value);
  if (typeof value === "number" && Number.isInteger(value)) return wholeInRange(value);
  return [false, "must be an integer"];
}

export class Validator {
  private data: Record<string, unknown>;
  private validationErrors: ValidationError[] = [];

  constructor(data?: Record<string, unknown> | null) {
    this.data = data && typeof data === "object" && !Array.isArray(data)
      ? data as Record<string, unknown>
      : {};
  }

  /** Check that one or more fields are present and non-empty. */
  required(...fields: string[]): this {
    for (const field of fields) {
      const value = this.data[field];
      if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
        this.validationErrors.push({ field, message: `${field} is required` });
      }
    }
    return this;
  }

  /** Check that a field contains a valid email address. */
  email(field: string): this {
    const value = this.data[field];
    if (value === undefined || value === null) return this;
    if (typeof value !== "string" || !EMAIL_REGEX.test(value)) {
      this.validationErrors.push({ field, message: `${field} must be a valid email address` });
    }
    return this;
  }

  /** Check that a string field has at least `length` characters. */
  minLength(field: string, length: number): this {
    const value = this.data[field];
    if (value === undefined || value === null) return this;
    if (typeof value !== "string" || value.length < length) {
      this.validationErrors.push({ field, message: `${field} must be at least ${length} characters` });
    }
    return this;
  }

  /** Check that a string field has at most `length` characters. */
  maxLength(field: string, length: number): this {
    const value = this.data[field];
    if (value === undefined || value === null) return this;
    if (typeof value !== "string" || value.length > length) {
      this.validationErrors.push({ field, message: `${field} must be at most ${length} characters` });
    }
    return this;
  }

  /**
   * Check that a field is a whole number, by the shapes conversion table
   * (ADR-0124): a whole JSON number, or plain decimal digits with an optional
   * sign, held to +/-9007199254740991. Hex, exponents, a space round the digits,
   * "1.0" and a list are refused; before 3.13.175 Node accepted them.
   */
  integer(field: string): this {
    const value = this.data[field];
    if (value === undefined || value === null) return this;
    const [ok, problem] = toWhole(value);
    if (!ok) this.validationErrors.push({ field, message: `${field} ${problem}` });
    return this;
  }

  /** Check that a numeric field is >= `minimum`. */
  min(field: string, minimum: number): this {
    const value = this.data[field];
    if (value === undefined || value === null) return this;
    const num = Number(value);
    if (isNaN(num)) return this;
    if (num < minimum) {
      this.validationErrors.push({ field, message: `${field} must be at least ${minimum}` });
    }
    return this;
  }

  /** Check that a numeric field is <= `maximum`. */
  max(field: string, maximum: number): this {
    const value = this.data[field];
    if (value === undefined || value === null) return this;
    const num = Number(value);
    if (isNaN(num)) return this;
    if (num > maximum) {
      this.validationErrors.push({ field, message: `${field} must be at most ${maximum}` });
    }
    return this;
  }

  /** Check that a field's value is one of the allowed values. */
  inList(field: string, allowed: unknown[]): this {
    const value = this.data[field];
    if (value === undefined || value === null) return this;
    if (!allowed.includes(value)) {
      this.validationErrors.push({ field, message: `${field} must be one of ${JSON.stringify(allowed)}` });
    }
    return this;
  }

  /**
   * Check that the whole of a field matches a regular expression. The pattern
   * must match from the first character to the last, so "abc" refuses "xabc"
   * and "abcx". To allow a match anywhere in the value, write ".*abc.*".
   */
  regex(field: string, pattern: RegExp | string): this {
    const value = this.data[field];
    if (value === undefined || value === null) return this;
    if (typeof value !== "string" || !matchesWhole(pattern, value)) {
      this.validationErrors.push({ field, message: `${field} does not match the required format` });
    }
    return this;
  }

  /** Return the list of validation errors (empty if valid). */
  errors(): ValidationError[] {
    return [...this.validationErrors];
  }

  /** Return true if no validation errors have been recorded. */
  isValid(): boolean {
    return this.validationErrors.length === 0;
  }
}

// Whole-value matching for a field's pattern (owner ruling, 2026-12-30). It
// lives here, not in a module of its own, so the core barrel loads nothing new;
// the ORM's field validation and the shapes reader import it from here.

/**
 * A pattern rewritten to match only the whole value, from the first character
 * to the last, as Python's re.fullmatch does: "abc" refuses "xabc" and "abcx",
 * and "a|b" takes only "a" or "b". RegExp.test alone finds a match anywhere.
 *
 * The source is wrapped as (?<![\s\S])(?:source)(?![\s\S]): "nothing before"
 * and "nothing after" are the ends of the text whatever the flags say, where
 * ^ and $ would be line ends under the m flag. The pattern keeps its flags
 * (i, m, s, u, v), less g and y, whose lastIndex would make a reused RegExp
 * answer differently on every call.
 */
export function wholeRegExp(pattern: RegExp | string): RegExp {
  const re = pattern instanceof RegExp ? pattern : new RegExp(pattern);
  const flags = re.flags.replace(/[gy]/g, "");
  return new RegExp(`(?<![\\s\\S])(?:${re.source})(?![\\s\\S])`, flags);
}

/** True when `pattern` matches the whole of `value`. */
export function matchesWhole(pattern: RegExp | string, value: string): boolean {
  return wholeRegExp(pattern).test(value);
}
