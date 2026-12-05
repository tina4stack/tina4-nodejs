/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

import type { RouteDefinition, Tina4Request, Tina4Response } from "../../core/src/index.js";
import type { DiscoveredModel } from "./model.js";
import type { FieldDefinition } from "./types.js";
import { getAdapter, getNamedAdapter, adapterQuery, adapterExecute, adapterFetch, quoteIdentifier } from "./database.js";
import { DatabaseResult } from "./databaseResult.js";
import { buildQuery, parseQueryString, resolveField, resolveFieldColumn, UnknownFieldError, InvalidQueryParameterError } from "./query.js";
import { validate } from "./validation.js";

/**
 * CRUD-MASS-ASSIGNMENT: filter a write body down to writable columns before
 * it is mapped to DB columns. Only DECLARED fields pass through (an unknown
 * key -- including a real-but-undeclared column like a framework-injected
 * `is_deleted` -- is dropped by construction, since it can never be `in
 * fields`); `is_deleted` is ALSO explicitly guarded for the case a model
 * chooses to declare it (soft-delete is mutated only by the DELETE handler,
 * never a POST/PUT body); and the primary key is stripped except a
 * genuinely natural (non-autoIncrement) key on CREATE, the documented way to
 * choose one (an autoIncrement CREATE has the database assign it -- a
 * client-supplied id previously passed straight into the INSERT column
 * list -- and every UPDATE strips it, because the row is addressed by the
 * URL `{id}` alone and a body PK would otherwise rename the row's own
 * identity column via the SET clause).
 */
function allowListedBody(
  fields: Record<string, FieldDefinition>,
  columnOf: (field: string) => string,
  pkField: string,
  body: Record<string, unknown> | null | undefined,
  isCreate: boolean,
): Record<string, unknown> {
  const pkDef = fields[pkField];
  const stripPk = isCreate ? pkDef?.autoIncrement === true : true;
  const allowed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body ?? {})) {
    // ADR-0069 (G1): the SAME resolver the list route uses - a declared field
    // by its property or its column; anything else (including an inherited
    // Object property such as "constructor") is dropped.
    const field = resolveField(fields, columnOf, key);
    if (field === null) continue;
    if (field === "is_deleted") continue;
    if (stripPk && field === pkField) continue;
    allowed[field] = value;
  }
  return allowed;
}

/**
 * Auto-CRUD — discovers ORM models and auto-generates REST endpoints.
 *
 * Generated endpoints per model:
 *   GET    /api/{table}        — list with pagination, filtering, sorting
 *   GET    /api/{table}/{id}   — get single record
 *   POST   /api/{table}        — create record
 *   PUT    /api/{table}/{id}   — update record
 *   DELETE /api/{table}/{id}   — delete record
 */
/**
 * Options accepted by the AutoCrud registration API.
 *
 * `public` is the cross-backend escape hatch (parity with python's `public=True`
 * and php's `bool $public`). Write routes (POST/PUT/DELETE) are secure-by-default
 * — the router gates them unless a def sets `secure: false`. Set `public: true`
 * to open the generated write routes explicitly. Reads (GET) are public by
 * default (ADR-0094); `secureReads: true` makes the list and get-by-id routes
 * require a token as well, as a `secure: true` route does, and route lists and
 * Swagger then show them secured.
 */
export interface AutoCrudOptions {
  /** When true, the generated write routes (POST/PUT/DELETE) are OPEN (secure:false). Default false → secure. */
  public?: boolean;
  /** When true, the read routes (GET list, GET by id) require a token (secure:true). Default false → public reads. */
  secureReads?: boolean;
}

export class AutoCrud {
  private static registered: Map<string, DiscoveredModel> = new Map();
  /** tableName -> public-writes flag (default secure); mirrors php's `$this->public`. */
  private static publicWrites: Map<string, boolean> = new Map();
  /** tableName -> secure-reads flag (default public reads); mirrors php's `$this->secureReads`. */
  private static secureReads: Map<string, boolean> = new Map();

  /**
   * Register a model for auto-CRUD.
   *
   * @param options.public If true, the generated write routes are OPEN (no auth).
   *   Default (false) keeps them secure-by-default, matching the framework's write gate.
   * @param options.secureReads If true, the read routes (GET list, GET by id) require a
   *   token too. Default (false) keeps reads public (ADR-0094).
   */
  static register(model: DiscoveredModel, prefix: string = "/api", options: AutoCrudOptions = {}): void {
    const tableName = model.definition.tableName;
    if (!tableName) {
      throw new Error(`AutoCrud: model has no tableName set.`);
    }
    AutoCrud.registered.set(tableName, model);
    AutoCrud.publicWrites.set(tableName, options.public === true);
    AutoCrud.secureReads.set(tableName, options.secureReads === true);
  }

  /**
   * Discover models from the provided array and register them.
   * (In Node.js, models are discovered by the server and passed in.)
   */
  static discover(discoveredModels: DiscoveredModel[], prefix: string = "/api", options: AutoCrudOptions = {}): string[] {
    const names: string[] = [];
    for (const model of discoveredModels) {
      AutoCrud.register(model, prefix, options);
      names.push(model.definition.tableName);
    }
    return names;
  }

  /**
   * Return all registered models.
   */
  static models(): Map<string, DiscoveredModel> {
    return new Map(AutoCrud.registered);
  }

  /**
   * Clear all registered models (useful for testing).
   */
  static clear(): void {
    AutoCrud.registered.clear();
    AutoCrud.publicWrites.clear();
    AutoCrud.secureReads.clear();
  }

  /**
   * Generate route definitions for all registered models, honouring each
   * model's per-table `public` and `secureReads` flags (set at register/discover time).
   */
  static generateRoutes(): RouteDefinition[] {
    const routes: RouteDefinition[] = [];
    for (const [tableName, model] of AutoCrud.registered) {
      const isPublic = AutoCrud.publicWrites.get(tableName) === true;
      const readsSecure = AutoCrud.secureReads.get(tableName) === true;
      routes.push(...generateCrudRoutes([model], { public: isPublic, secureReads: readsSecure }));
    }
    return routes;
  }
}

/**
 * Filter discovered models down to those that explicitly opted into auto-CRUD via
 * `static autoCrud = true` (the documented opt-in gate; default false). The server
 * passes only these to generateCrudRoutes, so a model without the flag gets no CRUD
 * endpoints. Exported so the opt-in gate is locked in by a test rather than
 * re-implemented at each call site.
 */
export function crudEligibleModels(models: DiscoveredModel[]): DiscoveredModel[] {
  return models.filter(
    (m) => (m.modelClass as { autoCrud?: boolean } | undefined)?.autoCrud === true,
  );
}

/**
 * Generate CRUD route definitions for the given models.
 * (Standalone function for backward compatibility.)
 *
 * @param options.public When true, the generated write routes (POST/PUT/DELETE)
 *   opt OUT of the router's secure-by-default write gate (`secure: false`) — the
 *   cross-backend escape hatch (parity with python `public=True` / php `$public`).
 *   Default (false) leaves `secure` unset so the router gates writes (secure:true).
 *   GET routes are unaffected (reads are already public).
 * @param options.secureReads When true, the GET list and GET-by-id routes are
 *   `secure: true` (a token is required). Default (false) leaves reads public.
 */
export function generateCrudRoutes(models: DiscoveredModel[], options: AutoCrudOptions = {}): RouteDefinition[] {
  const routes: RouteDefinition[] = [];
  // Only writes are gated; `public` flips them open. Spread this into POST/PUT/
  // DELETE defs so the default path leaves `secure` unset (router → secure:true).
  const writeSecurity = options.public === true ? { secure: false as const } : {};
  // Reads are public unless `secureReads` opts them in to the token gate.
  const readSecurity = options.secureReads === true ? { secure: true as const } : {};

  for (const { definition } of models) {
    const { tableName, fields, softDelete, tableFilter, fieldMapping, dbName } = definition;

    // The connection the model is bound to (`static _db = "name"`), never the
    // global default behind its back - the same resolution BaseModel.getDb() uses.
    const modelAdapter = () => (dbName ? getNamedAdapter(dbName) : getAdapter());
    const basePath = `/api/${tableName}`;
    const mapping = fieldMapping ?? {};

    // Helper to get DB column name for a JS property name
    const getDbCol = (prop: string): string => mapping[prop] ?? prop;

    // Find primary key field (JS property name) and its DB column name
    const pkField = Object.entries(fields).find(([, def]) => def.primaryKey)?.[0] ?? "id";
    const pkColumn = getDbCol(pkField);

    // Build extra WHERE conditions for soft delete and table filter
    const extraConditions: string[] = [];
    if (softDelete) {
      // Bare, like BaseModel's soft-delete filter: resolves on every engine
      // (Firebird folds it to IS_DELETED, the name its DDL created).
      extraConditions.push(`is_deleted = 0`);
    }
    if (tableFilter) {
      extraConditions.push(tableFilter);
    }

    // GET /api/{table} -- List with filtering and pagination
    routes.push({
      method: "GET",
      pattern: basePath,
      ...readSecurity,
      meta: {
        summary: `List ${tableName}`,
        tags: [tableName],
      },
      handler: async (req: Tina4Request, res: Tina4Response) => {
        const adapter = modelAdapter();
        const q = (name: string): string => quoteIdentifier(adapter, name);

        // Parse query params for filtering / sorting / pagination.
        // limit/offset/page are the CLAMPED/CAPPED values buildQuery actually used
        // for the SQL (PAGE-DEC-01: page >= 1, per-page <= DEFAULT_ROW_CAP) — read
        // them back here instead of recomputing from the raw qp, so the envelope
        // can never drift from the query that ran.
        //
        // Filter keys and sort fields resolve against the model's DECLARED fields
        // (ADR-0069); an unknown one is a 400 before any SQL runs.
        // A wrong-shaped value (a list/map where one value belongs) is a 400 too.
        let built: ReturnType<typeof buildQuery>;
        try {
          const qp = parseQueryString(req.query ?? {});
          // ADR-0094: resolve the model's declared string/text columns for the
          // ?search term (OR'd LIKE %term%). Resolved from the model, never the
          // request, so only declared columns reach SQL (ADR-0069). A model with
          // no string/text column yields an empty list and search matches nothing.
          if ((qp.search ?? "").trim() !== "") {
            qp.searchColumns = Object.entries(fields)
              .filter(([, def]) => def.type === "string" || def.type === "text")
              .map(([name]) => getDbCol(name));
          }
          built = buildQuery(tableName, qp, extraConditions, q, (key) => resolveFieldColumn(fields, getDbCol, key));
        } catch (err) {
          if (err instanceof UnknownFieldError) {
            res.error("UNKNOWN_FIELD", err.message, 400);
            return;
          }
          if (err instanceof InvalidQueryParameterError) {
            res.error("INVALID_QUERY_PARAMETER", err.message, 400);
            return;
          }
          throw err;
        }
        const { pageSql, countSql, filterParams, limit, offset } = built;

        // adapterFetch pages in the engine's own syntax (LIMIT/OFFSET, OFFSET
        // FETCH on MSSQL, ROWS on Firebird) - the same path BaseModel reads use.
        const rows = await adapterFetch(adapter, pageSql, filterParams, limit, offset);

        // total is the TRUE total for the filter (a COUNT probe), NEVER the number
        // of rows this page returned (ADR-0043).
        const countRow = await adapterQuery(adapter, countSql, filterParams);
        const total = Number(countRow[0]?.total ?? 0);

        // The REST list envelope IS the canonical paginate envelope: exactly the
        // seven snake_case keys DatabaseResult.toPaginate() builds — records, total,
        // page, per_page, total_pages, limit, offset — so this endpoint and
        // db.fetch(...).toPaginate() can never drift (ADR-0043). No `data` alias, no
        // camelCase `totalPages`, no nested `meta`.
        res.json(new DatabaseResult(rows, undefined, total, limit, offset).toPaginate());
      },
    });

    // GET /api/{table}/:id -- Get by ID
    routes.push({
      method: "GET",
      pattern: `${basePath}/{id}`,
      ...readSecurity,
      meta: {
        summary: `Get ${tableName} by ID`,
        tags: [tableName],
      },
      handler: async (req: Tina4Request, res: Tina4Response) => {
        const adapter = modelAdapter();
        const q = (name: string): string => quoteIdentifier(adapter, name);

        const conditions = [`${q(pkColumn)} = ?`, ...extraConditions];
        const rows = await adapterQuery(adapter,
          `SELECT * FROM ${q(tableName)} WHERE ${conditions.join(" AND ")}`,
          [req.params.id],
        );

        if (rows.length === 0) {
          res.status(404).json({ error: "Not Found", statusCode: 404 });
          return;
        }

        res.json({ data: rows[0] });
      },
    });

    // POST /api/{table} -- Create (secure-by-default; secure:false only when public)
    routes.push({
      method: "POST",
      pattern: basePath,
      ...writeSecurity,
      meta: {
        summary: `Create ${tableName}`,
        tags: [tableName],
      },
      handler: async (req: Tina4Request, res: Tina4Response) => {
        const adapter = modelAdapter();
        const q = (name: string): string => quoteIdentifier(adapter, name);
        const rawBody = req.body as Record<string, unknown>;

        // CRUD-MASS-ASSIGNMENT: allow-list before anything downstream (both
        // validation and persistence) ever sees the body.
        const body = allowListedBody(fields, getDbCol, pkField, rawBody, true);

        // Validate against field definitions
        const errors = validate(body, fields);
        if (errors.length > 0) {
          res.status(422).json({ error: "Validation failed", errors });
          return;
        }

        // Map JS property names to DB column names
        const dbBody: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(body)) {
          dbBody[getDbCol(key)] = value;
        }

        const columns = Object.keys(dbBody);
        const values = Object.values(dbBody);
        const placeholders = columns.map(() => "?").join(", ");

        // The generated key comes back three ways, as in BaseModel.save():
        // PostgreSQL and Firebird take a trailing RETURNING, MSSQL an OUTPUT
        // INSERTED clause before VALUES, and SQLite / MySQL report it through
        // lastInsertId(). The engine comes from getDatabaseType(): getAdapter()
        // hands back the CachedDatabaseAdapter wrapper, whose class name never
        // names the engine (and a bundler may rename it - tina4-nodejs#227).
        // Reading the class name sent RETURNING to every engine, which MySQL
        // and MSSQL reject, so POST answered 500 on both.
        const engine = adapter.getDatabaseType?.() ?? "sqlite";
        const returning = engine === "postgres" || engine === "firebird" ? ` RETURNING ${q(pkColumn)}` : "";
        const output = engine === "mssql" ? ` OUTPUT INSERTED.${q(pkColumn)}` : "";
        const insertSql =
          `INSERT INTO ${q(tableName)} (${columns.map((c) => q(c)).join(", ")})${output} VALUES (${placeholders})${returning}`;

        const insertResult = await adapterExecute(adapter, insertSql, values);

        // Recover the new PK from the returned row, else lastInsertId().
        let lastId: unknown = null;
        if (insertResult && typeof insertResult === "object") {
          const rrows = (insertResult as any).rows;
          if (Array.isArray(rrows) && rrows[0]) {
            lastId = rrows[0][pkColumn] ?? rrows[0].id ?? null;
          }
        }
        if (lastId === null || lastId === undefined) {
          lastId = adapter.lastInsertId();
        }

        // Fetch the created record to include auto-generated fields (e.g. id)
        const created = await adapterQuery(adapter,
          `SELECT * FROM ${q(tableName)} WHERE ${q(pkColumn)} = ?`,
          [lastId],
        );

        res.status(201).json({ data: created[0] ?? { ...body, [pkField]: lastId } });
      },
    });

    // PUT /api/{table}/:id -- Update (secure-by-default; secure:false only when public)
    routes.push({
      method: "PUT",
      pattern: `${basePath}/{id}`,
      ...writeSecurity,
      meta: {
        summary: `Update ${tableName}`,
        tags: [tableName],
      },
      handler: async (req: Tina4Request, res: Tina4Response) => {
        const adapter = modelAdapter();
        const q = (name: string): string => quoteIdentifier(adapter, name);
        const rawBody = req.body as Record<string, unknown>;

        // CRUD-MASS-ASSIGNMENT: allow-list -- the row is addressed by the URL
        // {id} alone, so a body PK is stripped (never lets the write rename
        // the row's own identity column or, on a mis-wired WHERE, redirect
        // to a different row); is_deleted is guarded the same as create.
        const body = allowListedBody(fields, getDbCol, pkField, rawBody, false);

        // Feature 19 (VALID-NODE-PUT-NOVALIDATE): the update path validates the
        // request body too — previously only POST did, so a PUT could write
        // type/length/pattern-violating data a create would reject. isUpdate=true
        // wires the partial-update mode: an absent field is not spuriously
        // "required" (the row already has it), but a field that IS present is
        // still held to its type/length/pattern/range constraints.
        const errors = validate(body, fields, true);
        if (errors.length > 0) {
          res.status(422).json({ error: "Validation failed", errors });
          return;
        }

        const conditions = [`${q(pkColumn)} = ?`, ...extraConditions];
        const existing = await adapterQuery(adapter,
          `SELECT * FROM ${q(tableName)} WHERE ${conditions.join(" AND ")}`,
          [req.params.id],
        );
        if (existing.length === 0) {
          res.status(404).json({ error: "Not Found", statusCode: 404 });
          return;
        }

        // Map JS property names to DB column names
        const dbBody: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(body)) {
          dbBody[getDbCol(key)] = value;
        }

        // Nothing left to write once guarded/unknown keys are stripped (e.g.
        // a body of only `{is_deleted: 1}`) -- a no-op update, not a broken
        // empty SET clause.
        if (Object.keys(dbBody).length === 0) {
          res.json({ data: existing[0] });
          return;
        }

        const setClauses = Object.keys(dbBody)
          .map((col) => `${q(col)} = ?`)
          .join(", ");
        const values = [...Object.values(dbBody), req.params.id];

        await adapterExecute(adapter,
          `UPDATE ${q(tableName)} SET ${setClauses} WHERE ${q(pkColumn)} = ?`,
          values,
        );

        const updated = await adapterQuery(adapter,
          `SELECT * FROM ${q(tableName)} WHERE ${q(pkColumn)} = ?`,
          [req.params.id],
        );

        res.json({ data: updated[0] });
      },
    });

    // DELETE /api/{table}/:id -- Delete (secure-by-default; secure:false only when public)
    routes.push({
      method: "DELETE",
      pattern: `${basePath}/{id}`,
      ...writeSecurity,
      meta: {
        summary: `Delete ${tableName}`,
        tags: [tableName],
      },
      handler: async (req: Tina4Request, res: Tina4Response) => {
        const adapter = modelAdapter();
        const q = (name: string): string => quoteIdentifier(adapter, name);

        const conditions = [`${q(pkColumn)} = ?`, ...extraConditions];
        const existing = await adapterQuery(adapter,
          `SELECT * FROM ${q(tableName)} WHERE ${conditions.join(" AND ")}`,
          [req.params.id],
        );
        if (existing.length === 0) {
          res.status(404).json({ error: "Not Found", statusCode: 404 });
          return;
        }

        if (softDelete) {
          await adapterExecute(adapter,
            `UPDATE ${q(tableName)} SET is_deleted = 1 WHERE ${q(pkColumn)} = ?`,
            [req.params.id],
          );
          res.json({ message: "Deleted (soft)", data: existing[0] });
        } else {
          await adapterExecute(adapter,
            `DELETE FROM ${q(tableName)} WHERE ${q(pkColumn)} = ?`,
            [req.params.id],
          );
          res.json({ message: "Deleted", data: existing[0] });
        }
      },
    });
  }

  return routes;
}
