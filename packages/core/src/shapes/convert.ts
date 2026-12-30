/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

// tina4: ADR-0124 - the one conversion table for outside data.
/**
 * What counts as a whole number, a number, a yes/no, a date and text.
 *
 * Every rule here is a row of shapes_contract.json (feature 143), so the four
 * frameworks give the same answer for the same value. Each converter returns
 * `[true, value]` or `[false, problem]`, where the problem is the message after
 * the field's path.
 *
 * JavaScript's own readers are never handed outside text before the table has
 * passed it: Number() reads "0x1A", "1e3", " 12 " and "Infinity", and new Date()
 * reads a space for the T, local time when there is no offset, and rolls
 * 30 February over into March.
 */
import { WHOLE_MAX, toWhole, type Converted } from "../validator.js";

export { WHOLE_MAX, toWhole, type Converted };

const NUMBER_TEXT = /^[+-]?[0-9]+(?:\.[0-9]+)?$/;
const DATE_TEXT =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,9}))?)?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?)?$/;

export const NUMBER = "must be a number";
export const YESNO = "must be true or false";
export const DATE = "must be a valid date";
export const TEXT = "must be a string";

/** Any finite JSON number, or plain decimal text such as "2.50". */
export function toNumber(value: unknown): Converted<number> {
  let n = Number.NaN;
  if (typeof value === "string") {
    if (NUMBER_TEXT.test(value)) n = Number(value);
  } else if (typeof value === "number") {
    n = value;
  }
  return Number.isFinite(n) ? [true, n] : [false, NUMBER];
}

/**
 * true/false, 1/0, their text forms "true"/"false"/"1"/"0", and "on" - the text
 * a ticked HTML checkbox with no value sends (owner, 2026-12-30). Nothing else:
 * "off", "yes" and "ON" are refused.
 */
export function toYesNo(value: unknown): Converted<boolean> {
  if (typeof value === "boolean") return [true, value];
  if (value === 1 || value === "true" || value === "1" || value === "on") return [true, true];
  if (value === 0 || value === "false" || value === "0") return [true, false];
  return [false, YESNO];
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function daysIn(year: number, month: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1];
}

/** The offset in minutes east of UTC: "Z" or none is 0, "+02:00" is 120. */
function offsetMinutes(zone: string | undefined): number {
  if (!zone || zone === "Z") return 0;
  const minutes = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
  return zone[0] === "+" ? minutes : -minutes;
}

/** True when the parts name a moment the calendar and the clock really have. */
function realMoment(year: number, month: number, day: number, hour: number, minute: number, second: number): boolean {
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysIn(year, month)
    && hour <= 23 && minute <= 59 && second <= 59;
}

/**
 * YYYY-MM-DD, optionally with THH:MM, THH:MM:SS or a fraction of 1 to 9 digits,
 * then optionally Z or +HH:MM / -HH:MM. No offset means UTC. The calendar is
 * checked by hand, because Date rolls 30 February over; the year is set with
 * setUTCFullYear, because Date.UTC reads 0 to 99 as 1900 to 1999. A Date holds
 * milliseconds, so a longer fraction is cut there, never rounded.
 */
export function toDate(value: unknown): Converted<Date> {
  const m = typeof value === "string" ? DATE_TEXT.exec(value) : null;
  if (m === null) return [false, DATE];
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6]].map((part) => Number(part ?? 0));
  if (!realMoment(year, month, day, hour, minute, second)) return [false, DATE];
  const millis = Number((m[7] ?? "").padEnd(3, "0").slice(0, 3));
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, millis);
  const moment = new Date(local.getTime() - offsetMinutes(m[8]) * 60_000);
  // An offset can carry a moment out of the years the table allows:
  // 0001-01-01T00:30+01:00 is before the first instant.
  const utcYear = moment.getUTCFullYear();
  return utcYear >= 1 && utcYear <= 9999 ? [true, moment] : [false, DATE];
}

/** A JSON string, kept exactly as sent. A number is not text. */
export function toText(value: unknown): Converted<string> {
  return typeof value === "string" ? [true, value] : [false, TEXT];
}
