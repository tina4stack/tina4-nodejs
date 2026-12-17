/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import type { FieldDefinition, QueryOptions } from "./types.js";
import { DEFAULT_ROW_CAP } from "./database.js";

/**
 * The offset ceiling, 2^53-1 (Number.MAX_SAFE_INTEGER): the largest integer
 * every runtime in the family holds exactly, inside PostgreSQL's bigint. A
 * bigger offset - sent directly or derived from a huge ?page= - is clamped to
 * it rather than reaching the driver, where it was a 500.
 */
export const MAX_OFFSET = Number.MAX_SAFE_INTEGER;
import { quoteIdentifierAnsi } from "./adapters/sqlDialect.js";

export interface ParsedQuery {
  where: string;
  orderBy: string;
  limit: number;
  offset: number;
  params: unknown[];
}

/**
 * Resolve a caller-supplied key to the model's DB column, or null when the key
 * is not a declared field.
 *
 * tina4: ADR-0069 - identifiers that reach SQL come from the model, never the
 * request. The key may be a declared field (property) name or that field's
 * column name; either way the column returned is the model's own, so nothing
 * but a declared column can be emitted. `columnOf` is the caller's existing
 * property->column mapping (BaseModel.getDbColumn / AutoCrud's getDbCol), so
 * the mapping rule lives in one place. Own keys only, so an inherited Object
 * property can never resolve. Used by AutoCrud (filter + sort) and by
 * BaseModel.find(object).
 */
export function resolveFieldColumn(
  fields: Record<string, FieldDefinition>,
  columnOf: (field: string) => string,
  key: string,
): string | null {
  const field = resolveField(fields, columnOf, key);
  return field === null ? null : columnOf(field);
}

/**
 * The declared FIELD (property) name a key names - by the field name itself or
 * by its column - or null. The write-side twin of resolveFieldColumn(): AutoCrud
 * writes need the field, to validate the body and then map it to its column.
 */
export function resolveField(
  fields: Record<string, FieldDefinition>,
  columnOf: (field: string) => string,
  key: string,
): string | null {
  if (Object.hasOwn(fields, key)) return key;
  for (const field of Object.keys(fields)) {
    if (columnOf(field) === key) return field;
  }
  return null;
}

/** A filter or sort key that does not resolve to a declared model field. */
export class UnknownFieldError extends Error {
  readonly kind: "filter" | "sort";
  readonly field: string;

  constructor(kind: "filter" | "sort", field: string) {
    super(`Unknown ${kind} field '${field}'`);
    this.name = "UnknownFieldError";
    this.kind = kind;
    this.field = field;
  }
}

/** A query parameter whose SHAPE is wrong (a list or map where one value belongs). */
export class InvalidQueryParameterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidQueryParameterError";
  }
}

const filterValueError = (field: string): InvalidQueryParameterError =>
  new InvalidQueryParameterError(`Filter value for '${field}' must be a single value`);

/**
 * Build the list SQL from parsed query options.
 *
 * `quote` renders every table/column name the builder emits - pass the bound
 * adapter's dialect (`(name) => quoteIdentifier(adapter, name)`); the default is
 * the ANSI `"name"`.
 *
 * Every filter key and sort field is passed through `resolveColumn` (see
 * resolveFieldColumn) and only the column it returns is emitted; a key it does
 * not resolve throws UnknownFieldError before any SQL exists. With no
 * resolver, no filter or sort key resolves (ADR-0069).
 */
/**
 * ADR-0094: ?search=term filters the list - a LIKE %term% OR'd across the
 * model's declared string/text columns (already resolved + passed in by the
 * caller), added to the WHERE before limit/offset so the COUNT reflects the
 * filtered set. The columns come from the model, never the request, so the
 * identifiers are safe; the term itself is bound. A model with no string/text
 * column simply matches nothing (the handler passes an empty list).
 */
function applySearch(
  options: QueryOptions,
  conditions: string[],
  params: unknown[],
  quote: (name: string) => string,
): void {
  const searchTerm = (options.search ?? "").trim();
  if (searchTerm === "" || !options.searchColumns || options.searchColumns.length === 0) return;
  const likeParts = options.searchColumns.map((col) => `${quote(col)} LIKE ?`);
  conditions.push(`(${likeParts.join(" OR ")})`);
  for (const _ of options.searchColumns) params.push(`%${searchTerm}%`);
}

/**
 * Build the ORDER BY clause from ?sort. Comma-separated parts, empty parts
 * skipped, a leading "-" = DESC. ORDER BY is built only from resolved columns
 * and the words ASC / DESC. ADR-0094: a single bare ?sort=column honours
 * ?sort_dir=asc|desc (the CRUD grid's spelling); a comma list or a leading "-"
 * keeps its own inline direction and ignores sort_dir.
 */
/** One resolved "col ASC|DESC" ORDER BY term, or null for an empty part. */
function orderPart(
  rawPart: string,
  bareDir: string | null,
  column: (kind: "filter" | "sort", key: string) => string,
): string | null {
  const trimmed = rawPart.trim();
  if (trimmed === "") return null;
  const descending = trimmed.startsWith("-");
  const col = column("sort", descending ? trimmed.slice(1) : trimmed);
  return `${col} ${bareDir ?? (descending ? "DESC" : "ASC")}`;
}

function buildOrderClause(
  options: QueryOptions,
  column: (kind: "filter" | "sort", key: string) => string,
): string {
  if (!options.sort) return "";
  const rawParts = options.sort.split(",");
  const first = rawParts[0].trim();
  const singleBare = rawParts.length === 1 && first !== "" && !first.startsWith("-");
  const bareDir = singleBare && String(options.sortDir).toLowerCase() === "desc" ? "DESC" : null;
  const parts = rawParts
    .map((part) => orderPart(part, bareDir, column))
    .filter((term): term is string => term !== null);
  return parts.length > 0 ? `ORDER BY ${parts.join(", ")}` : "";
}

export function buildQuery(
  tableName: string,
  options: QueryOptions,
  extraConditions?: string[],
  quote: (name: string) => string = quoteIdentifierAnsi,
  resolveColumn: (key: string) => string | null = () => null,
): {
  sql: string; countSql: string; params: unknown[]; limit: number; offset: number; page: number;
  /** The same SELECT without LIMIT/OFFSET, for adapterFetch to page in the engine's own syntax. */
  pageSql: string;
  /** The filter parameters alone (params minus the trailing limit/offset). */
  filterParams: unknown[];
} {
  const conditions: string[] = [];
  const params: unknown[] = [];

  const column = (kind: "filter" | "sort", key: string): string => {
    const resolved = resolveColumn(key);
    if (resolved === null) throw new UnknownFieldError(kind, key);
    return quote(resolved);
  };

  // Add extra conditions (soft delete, table filter)
  if (extraConditions) {
    conditions.push(...extraConditions);
  }

  // Parse filters
  if (options.filter) {
    for (const [field, value] of Object.entries(options.filter)) {
      const col = column("filter", field);
      if (typeof value === "object" && value !== null) {
        // Operator filters: filter[age][gt]=25
        const ops = value as Record<string, unknown>;
        for (const [op, opVal] of Object.entries(ops)) {
          // Own keys only: an inherited name ("constructor") is not an operator,
          // and an unknown operator is an error, never silently dropped.
          if (!Object.hasOwn(operatorMap, op)) throw filterValueError(field);
          conditions.push(`${col} ${operatorMap[op]} ?`);
          params.push(opVal);
        }
      } else {
        // Exact match: filter[name]=John
        conditions.push(`${col} = ?`);
        params.push(value);
      }
    }
  }

  applySearch(options, conditions, params, quote);

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const orderClause = buildOrderClause(options, column);

  // Pagination — PAGE-DEC-01: clamp page >= 1 BEFORE deriving offset, so
  // offset=(page-1)*limit can never go negative (a page=0/negative request used
  // to hand the driver a negative OFFSET - a hard error on PostgreSQL and a
  // silent-wrong result on SQLite), and cap the per-page size at DEFAULT_ROW_CAP
  // (100 - the same row cap Database.fetch()/BaseModel.all() already share) so a
  // client cannot request the whole table in one query. Returning the clamped
  // limit/offset/page (not just using them locally) lets the caller build the
  // REST envelope from the values the SQL actually used, instead of recomputing
  // the same arithmetic a second time from the raw, unclamped query params.
  // PAGE-DEC-01 completed (3.13.171): the same clamp at the other end. The
  // per-page size is floored at 1, so ?limit=0 can no longer bypass the cap,
  // and the offset is clamped to MAX_OFFSET, so a huge ?offset= or ?page= is
  // clamped instead of a 500. page is re-derived from the clamped offset.
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_ROW_CAP, DEFAULT_ROW_CAP));
  const offset = Math.min((Math.max(options.page ?? 1, 1) - 1) * limit, MAX_OFFSET);
  const page = Math.min(Math.floor(offset / limit) + 1, MAX_OFFSET);

  const pageSql = `SELECT * FROM ${quote(tableName)} ${whereClause} ${orderClause}`.trimEnd();
  const sql = `SELECT * FROM ${quote(tableName)} ${whereClause} ${orderClause} LIMIT ? OFFSET ?`;
  const countSql = `SELECT COUNT(*) as total FROM ${quote(tableName)} ${whereClause}`;

  return {
    sql,
    countSql,
    params: [...params, limit, offset],
    limit,
    offset,
    page,
    pageSql,
    filterParams: params,
  };
}

/**
 * Parse filter params: filter[name]=John or filter[age][gt]=25. ANY key
 * inside the brackets is captured - buildQuery rejects one that is not a
 * declared field rather than it being silently ignored here (ADR-0069).
 * A second bracket must be a known operator; a list (filter[name][]), a map
 * (filter[name][x]) or a nested key is a wrong-shaped value and throws
 * InvalidQueryParameterError. `sort[...]` is a list/map where a single
 * comma-separated string belongs, and throws the same way.
 * A null-prototype map, so a "__proto__" key is stored (and then rejected)
 * instead of silently re-pointing the object's prototype.
 */
function parseFilterParams(query: Record<string, string>): Record<string, unknown> {
  const filter: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(query)) {
    if (key.startsWith("sort[")) {
      throw new InvalidQueryParameterError("Query parameter 'sort' must be a single comma-separated string");
    }
    if (!key.startsWith("filter[")) continue;
    addFilterKey(filter, key, value);
  }
  return filter;
}

/** Store one filter[field] / filter[field][op] param into the filter map. */
function addFilterKey(filter: Record<string, unknown>, key: string, value: string): void {
  const filterMatch = key.match(/^filter\[([^\]]*)\](.*)$/s);
  if (!filterMatch) throw new UnknownFieldError("filter", key.slice("filter[".length));
  const [, field, rest] = filterMatch;
  if (rest === "") {
    filter[field] = value;
    return;
  }
  const operator = rest.match(/^\[([^[\]]*)\]$/)?.[1];
  if (operator === undefined || !Object.hasOwn(operatorMap, operator)) throw filterValueError(field);
  if (!filter[field] || typeof filter[field] !== "object") {
    filter[field] = {};
  }
  (filter[field] as Record<string, string>)[operator] = value;
}

/** A query-string value as a whole number (optional sign, surrounding spaces), else undefined. */
function queryInt(value: string | undefined): number | undefined {
  if (value === undefined || !/^\s*[+-]?\d+\s*$/.test(value)) return undefined;
  return Number(value.trim());
}

export function parseQueryString(query: Record<string, string>): QueryOptions {
  const options: QueryOptions = {};

  const filter = parseFilterParams(query);
  if (Object.keys(filter).length > 0) {
    options.filter = filter;
  }

  if (query.sort) options.sort = query.sort;
  // ADR-0094: the CRUD grid's search + single-column sort direction.
  if (query.search !== undefined) options.search = query.search;
  if (query.sort_dir !== undefined) options.sortDir = query.sort_dir;
  // A non-numeric ?page= / ?limit= / ?offset= falls back to its default, as in
  // Python: parseInt("abc") is NaN, and Math.max(1, NaN) is NaN, which reached
  // the SQL as a 500.
  const page = queryInt(query.page);
  if (page !== undefined) options.page = page;
  const limit = queryInt(query.limit);
  if (limit !== undefined) options.limit = limit;
  // Allow ?offset= as an alternative to ?page= (offset-based pagination)
  const offset = queryInt(query.offset);
  if (offset !== undefined) {
    // Floor the divisor at 1 so ?limit=0 cannot divide by zero (NaN page); a
    // negative ?offset= floors to page <= 0, which buildQuery clamps to page 1.
    const divisor = Math.max(1, options.limit ?? DEFAULT_ROW_CAP);
    // Convert offset → page so the rest of the pipeline stays unchanged
    options.page = Math.floor(offset / divisor) + 1;
  }

  return options;
}

const operatorMap: Record<string, string> = {
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
  ne: "!=",
  like: "LIKE",
};
