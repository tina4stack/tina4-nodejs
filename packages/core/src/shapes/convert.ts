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

/** Plain decimal text such as "2.50" as a number, else NaN. Number() alone reads "1e3" and "0x1A". */
function numberText(text: string): number {
  return NUMBER_TEXT.test(text) ? Number(text) : Number.NaN;
}

/** Any finite JSON number, or plain decimal text such as "2.50". */
export function toNumber(value: unknown): Converted<number> {
  const n = typeof value === "number" ? value : typeof value === "string" ? numberText(value) : Number.NaN;
  return Number.isFinite(n) ? [true, n] : [false, NUMBER];
}

// The only values a yes/no takes besides true and false themselves.
const YESNO_VALUES = new Map<unknown, boolean>([
  [1, true], ["true", true], ["1", true], ["on", true],
  [0, false], ["false", false], ["0", false],
]);

/**
 * true/false, 1/0, their text forms "true"/"false"/"1"/"0", and "on" - the text
 * a ticked HTML checkbox with no value sends (owner, 2026-12-30). Nothing else:
 * "off", "yes" and "ON" are refused.
 */
export function toYesNo(value: unknown): Converted<boolean> {
  if (typeof value === "boolean") return [true, value];
  const answer = YESNO_VALUES.get(value);
  return answer === undefined ? [false, YESNO] : [true, answer];
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysIn(year: number, month: number): number {
  return month === 2 && isLeap(year) ? 29 : DAYS_IN_MONTH[month - 1];
}

/** The offset in minutes east of UTC: "Z" or none is 0, "+02:00" is 120. */
function offsetMinutes(zone: string | undefined): number {
  if (zone === undefined || zone === "Z") return 0;
  const minutes = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
  return zone[0] === "+" ? minutes : -minutes;
}

/** The date and time parts a matched date names, a missing time part as 0. */
function partsOf(m: RegExpExecArray): number[] {
  return m.slice(1, 7).map((part) => Number(part ?? 0));
}

/** True when the parts name a moment the calendar and the clock really have. */
function realMoment([year, month, day, hour, minute, second]: number[]): boolean {
  const ranges: Array<[number, number, number]> = [
    [year, 1, 9999], [month, 1, 12], [day, 1, daysIn(year, month)], [hour, 0, 23], [minute, 0, 59], [second, 0, 59],
  ];
  return ranges.every(([value, low, high]) => value >= low && value <= high);
}

/** A fraction of a second as whole milliseconds, cut, never rounded: ".123456" is 123. */
function millisOf(fraction: string | undefined): number {
  return Number((fraction ?? "").padEnd(3, "0").slice(0, 3));
}

/** True for a moment in the years the table allows, 0001 to 9999, read in UTC. */
function inYears(moment: Date): boolean {
  const year = moment.getUTCFullYear();
  return year >= 1 && year <= 9999;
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
  const parts = partsOf(m);
  if (!realMoment(parts)) return [false, DATE];
  const [year, month, day, hour, minute, second] = parts;
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, millisOf(m[7]));
  // An offset can carry a moment out of the years the table allows:
  // 0001-01-01T00:30+01:00 is before the first instant.
  const moment = new Date(local.getTime() - offsetMinutes(m[8]) * 60_000);
  return inYears(moment) ? [true, moment] : [false, DATE];
}

/** A JSON string, kept exactly as sent. A number is not text. */
export function toText(value: unknown): Converted<string> {
  return typeof value === "string" ? [true, value] : [false, TEXT];
}
