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

  /** Check that a field is an integer (or can be parsed as one). */
  integer(field: string): this {
    const value = this.data[field];
    if (value === undefined || value === null) return this;
    if (typeof value === "boolean" || !Number.isInteger(Number(value)) || String(value).trim() === "") {
      this.validationErrors.push({ field, message: `${field} must be an integer` });
    }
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
