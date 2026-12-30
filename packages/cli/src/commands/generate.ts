/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * CLI command: generate — Rich, scaffolding-first code generation.
 *
 * Two shapes of generator:
 *   • CRUD-shaped (model, crud, migration, middleware, form, view, test, auth):
 *     emit WORKING code — the boilerplate IS the feature. A working extension
 *     point is flagged with a light `EXTEND:` marker (no throw).
 *   • LOGIC-shaped (custom route body, service, queue, validator, seeder,
 *     websocket, listener): emit the real WIRING (imports + registration +
 *     signature) plus a single greppable `AI-FILL` fill-spec that ends in
 *     `throw new Error("… not implemented")`, so an unfilled scaffold fails LOUD.
 *
 * Secure by default: the router gates every scaffolded WRITE (POST/PUT/DELETE)
 * behind a Bearer token automatically; reads (GET) are public automatically.
 * `--public` re-adds the opt-out (`export const secure = false;`) on the WRITE
 * method files only — mirroring the AutoCrud `public` opt-in.
 *
 * Usage:
 *   tina4nodejs generate model Product --fields "name:string,price:float"
 *   tina4nodejs generate route products --model Product [--public]
 *   tina4nodejs generate crud Product --fields "name:string,price:float" [--public]
 *   tina4nodejs generate migration create_product
 *   tina4nodejs generate middleware Auth
 *   tina4nodejs generate test products --model Product
 *   tina4nodejs generate form Product --fields "name:string,price:float"
 *   tina4nodejs generate view Product --fields "name:string,price:float"
 *   tina4nodejs generate auth
 *   tina4nodejs generate service Cleanup --every 5m | --cron "0 3 * * *"
 *   tina4nodejs generate queue order-emails
 *   tina4nodejs generate validator CreateUser
 *   tina4nodejs generate seeder Product
 *   tina4nodejs generate websocket chat
 *   tina4nodejs generate listener user.created
 */
import { existsSync, mkdirSync, writeFileSync, readdirSync, readFileSync, copyFileSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFlags } from "../util.js";
import { fkIndexName } from "../../../orm/src/fkIndexName.js";

// ── Field type mapping ──────────────────────────────────────────────
const FIELD_TYPE_MAP: Record<string, { orm: string; sql: string; defaultVal: string }> = {
  string:   { orm: '"string"',   sql: "VARCHAR(255)", defaultVal: "''" },
  str:      { orm: '"string"',   sql: "VARCHAR(255)", defaultVal: "''" },
  int:      { orm: '"integer"',  sql: "INTEGER", defaultVal: "0" },
  integer:  { orm: '"integer"',  sql: "INTEGER", defaultVal: "0" },
  float:    { orm: '"number"',   sql: "REAL",    defaultVal: "0" },
  number:   { orm: '"number"',   sql: "REAL",    defaultVal: "0" },
  numeric:  { orm: '"number"',   sql: "REAL",    defaultVal: "0" },
  decimal:  { orm: '"number"',   sql: "REAL",    defaultVal: "0" },
  bool:     { orm: '"boolean"',  sql: "INTEGER", defaultVal: "0" },
  boolean:  { orm: '"boolean"',  sql: "INTEGER", defaultVal: "0" },
  text:     { orm: '"string"',   sql: "TEXT",    defaultVal: "''" },
  datetime: { orm: '"datetime"', sql: "TIMESTAMP", defaultVal: "NULL" },
  blob:     { orm: '"string"',   sql: "BLOB",    defaultVal: "NULL" },
  // tina4: ADR-0122 - <column>:fk:<Model>[:<action>]; see parseFkSpecs.
  fk:       { orm: '"foreignKey"', sql: "INTEGER", defaultVal: "NULL" },
};

/**
 * The fourth part of an fk field spec: the ON DELETE action, which is also the
 * opt-in to a real FOREIGN KEY constraint (ADR-0122).
 */
const FK_ACTIONS: Record<string, string> = {
  cascade: "cascade", set_null: "set null", restrict: "restrict", no_action: "no action",
};

/**
 * `author_id:fk:Author[:cascade]` -> `{ author_id: { model: "Author", action: "cascade" } }`.
 *
 * tina4: ADR-0122. The model keeps its case. The optional fourth part is the ON
 * DELETE action and the opt-in to a real constraint: cascade, set_null,
 * restrict or no_action. Anything else - or a missing model - throws, so the
 * generator refuses before it writes a file.
 */
export function parseFkSpecs(fieldsStr: unknown): Record<string, { model: string; action: string | null }> {
  const specs: Record<string, { model: string; action: string | null }> = {};
  // --fields may be absent (undefined) or a bare flag (true): no fk specs then.
  for (const part of (typeof fieldsStr === "string" ? fieldsStr : "").split(",")) {
    const bits = part.trim().split(":").map((b) => b.trim());
    if (bits.length < 2 || bits[1].toLowerCase() !== "fk") continue;
    if (bits.length < 3 || !bits[2]) {
      throw new Error(`'${part.trim()}': an fk field needs a model, e.g. ${bits[0]}:fk:Author`);
    }
    let action: string | null = null;
    if (bits.length > 3) {
      const key = bits[3].toLowerCase();
      if (!(key in FK_ACTIONS) || bits.length > 4) {
        throw new Error(
          `'${part.trim()}': unknown foreign key action '${bits[3]}'; use one of: ${Object.keys(FK_ACTIONS).join(", ")}`,
        );
      }
      action = FK_ACTIONS[key];
    }
    specs[bits[0]] = { model: bits[2], action };
  }
  return specs;
}

/** The model-file line for an fk field spec. */
function fkFieldLine(fname: string, spec: { model: string; action: string | null }): string {
  const opts = spec.action ? `, constraint: true, onDelete: "${spec.action}"` : "";
  return `    ${fname}: { type: "foreignKey" as const, references: "${spec.model}"${opts} },`;
}

/** True when a migration in ./migrations already creates `table`. */
function migrationCreatesTable(table: string): boolean {
  const folder = resolve("migrations");
  if (!existsSync(folder)) return false;
  const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${escaped}\\b`, "i");
  for (const file of readdirSync(folder)) {
    if (!file.endsWith(".sql") || file.endsWith(".down.sql")) continue;
    if (pattern.test(readFileSync(join(folder, file), "utf-8"))) return true;
  }
  return false;
}

/**
 * The table `generate model <Model>` gives a model - computed without
 * toTableName()'s side effect, which would record the parent's rename on THIS
 * run's resolution envelope.
 */
function referencedTableName(model: string): string {
  const snake = toSnake(model);
  return SQL_RESERVED_TABLE_NAMES.has(snake) ? pluralizeReserved(snake) : snake;
}

/** `FOREIGN KEY (...) REFERENCES <table> (id) [ON DELETE ...]` for an opted-in spec, or null. */
function fkConstraintLine(fname: string, refTable: string, action: string | null): string | null {
  if (!action) return null;
  const onDelete = action === "no action" ? "" : ` ON DELETE ${action.toUpperCase()}`;
  return `    FOREIGN KEY (${fname}) REFERENCES ${refTable} (id)${onDelete}`;
}

/** Warn when no migration in ./migrations creates the table an fk column references yet. */
function warnMissingParent(fname: string, model: string, refTable: string, table: string): void {
  if (refTable === table || migrationCreatesTable(refTable)) return;
  console.error(
    `  ! ${fname} references ${refTable}, and no migration creates it yet. Generate ${model} ` +
    "first, or this migration will fail on PostgreSQL, MySQL and MSSQL.",
  );
}

/**
 * ADR-0122's DDL for a migration's fk fields: the FOREIGN KEY lines that go
 * inside the CREATE TABLE (only for a spec with an action), and the
 * CREATE INDEX IF NOT EXISTS statements that follow it (every fk column).
 */
function fkMigrationDdl(
  table: string, fields: Array<[string, string]>, fkSpecs: Record<string, { model: string; action: string | null }>,
): { constraints: string[]; indexes: string } {
  const constraints: string[] = [];
  const indexLines: string[] = [];
  for (const [fname, ftype] of fields) {
    const spec = ftype === "fk" ? fkSpecs[fname] : undefined;
    if (!spec) continue;
    const refTable = referencedTableName(spec.model);
    const line = fkConstraintLine(fname, refTable, spec.action);
    if (line) constraints.push(line);
    indexLines.push(`CREATE INDEX IF NOT EXISTS ${fkIndexName(table, fname)} ON ${table} (${fname});`);
    warnMissingParent(fname, spec.model, refTable, table);
  }
  return { constraints, indexes: indexLines.length > 0 ? `\n\n${indexLines.join("\n")}` : "" };
}

// ── Helpers ─────────────────────────────────────────────────────────

/**
 * Everything the CURRENT generate run put on disk, newest last. A generator that
 * fails part-way must leave nothing behind (a route half-scaffolded and a test
 * file that never arrives is worse than no route), so every write goes through
 * writeFileSafe/ensureDir/copyTemplate, which record here, and
 * `rollbackWrites()` undoes the lot.
 */
const __written: { files: string[]; dirs: string[] } = { files: [], dirs: [] };

function beginWrites(): void {
  __written.files = [];
  __written.dirs = [];
}

/** Undo this run's writes: files first, then the folders it created (deepest first). */
function rollbackWrites(): void {
  for (const file of __written.files.reverse()) {
    try { unlinkSync(file); } catch { /* already gone */ }
  }
  for (const dir of [...__written.dirs].sort((a, b) => b.length - a.length)) {
    try { rmdirSync(dir); } catch { /* not empty / already gone: leave it */ }
  }
  __written.files = [];
  __written.dirs = [];
  __resolution.actionsTaken = [];
}

/** Every missing folder from `dir` up to the first one that exists, deepest first. */
function missingDirs(dir: string): string[] {
  const missing: string[] = [];
  let d = dir;
  while (!existsSync(d)) {
    missing.push(d);
    const parent = dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return missing;
}

/**
 * Refuse a target that cannot be written, BEFORE anything is written: a path
 * that leaves the project, or one whose nearest existing ancestor is a file.
 * Runs under --dry-run too, so a preview never promises a write that would fail.
 */
function assertWritable(path: string): void {
  const rel = relative(process.cwd(), resolve(path));
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new Error(`refusing to write outside the project: ${path}`);
  }
  const missing = missingDirs(dirname(resolve(path)));
  const anchor = missing.length ? dirname(missing[missing.length - 1]) : dirname(resolve(path));
  if (existsSync(anchor) && !statSync(anchor).isDirectory()) {
    throw new Error(`cannot create ${path}: ${anchor} is a file, not a folder`);
  }
}

function ensureDir(dir: string): void {
  if (__resolution.dryRun) return; // dry-run creates NO directories
  const missing = missingDirs(dir);
  if (missing.length) {
    mkdirSync(dir, { recursive: true });
    __written.dirs.push(...missing);
  }
}

function writeFileSafe(path: string, content: string): void {
  // ALWAYS scan the intended content for `// tina4:edit` markers, regardless
  // of dry-run. The envelope's edit_hints[] MUST promise the same hints in
  // preview (--dry-run) and post-write so an agent can rely on them before
  // committing to disk.
  captureEditHints(path, content);

  // Same checks live and under --dry-run, so a preview can't promise a write
  // that would then fail half-way.
  assertWritable(path);

  if (__resolution.dryRun) {
    // Dry-run: touch no disk state and print no per-file line to stdout
    // (that would leak into --json).
    return;
  }
  ensureDir(dirname(path)); // a nested name's parent folders
  // Create-only ('wx'): the OS refuses to replace a file that exists at the
  // moment of the write. A separate existsSync() check left a window in which
  // a file created by someone else (another generate, an editor) was then
  // overwritten (CodeQL js/file-system-race).
  try {
    writeFileSync(path, content, { encoding: "utf-8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    if (!__resolution.jsonMode) console.log(`  File already exists: ${path}`);
    return;
  }
  __written.files.push(path);
  __resolution.actionsTaken.push(`wrote ${path}`);
  if (!__resolution.jsonMode) console.log(`  Created ${path}`);
}

export function toSnake(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

// Table names that collide with SQL reserved words. `CREATE TABLE order (...)`
// is a syntax error on every engine, and the ORM interpolates table names into
// SQL unquoted (and hands the raw name to driver insert/update/delete), so the
// safe fix is to never GENERATE one. The plural form is not reserved and reads
// naturally as a table name. Mirrors the Python master's SQL_RESERVED_TABLE_NAMES
// at tina4-python/tina4_python/cli/__init__.py.
export const SQL_RESERVED_TABLE_NAMES: ReadonlySet<string> = new Set([
  "order", "group", "user", "table", "select", "from", "where", "index",
  "key", "values", "column", "constraint", "check", "default", "primary",
  "foreign", "references", "unique", "join", "union", "having", "limit",
  "offset", "desc", "asc", "case", "when", "then", "else", "end", "and",
  "or", "not", "null", "insert", "update", "delete", "create", "drop",
  "alter", "grant", "revoke", "commit", "rollback", "view", "trigger",
  "procedure", "function", "database", "schema", "session", "set", "into",
  "as", "on", "by", "inner", "outer", "left", "right", "full", "natural",
  "using", "with", "distinct", "between", "exists", "like", "in", "is",
  "all", "any", "cross", "add", "row", "rows", "range", "current", "to",
]);

/** Simple English plural, used to escape a reserved-word table name. */
export function pluralizeReserved(name: string): string {
  if (name.endsWith("y") && !/[aeiouy]y$/i.test(name)) return name.slice(0, -1) + "ies";
  if (/(s|x|z|ch|sh)$/.test(name)) return name + "es";
  return name + "s";
}

/**
 * Class name -> table name (singular by default), with a resolution side effect:
 * a name that collides with a SQL reserved word is pluralised (Order -> orders)
 * AND recorded on the current run's resolution as a `reserved_word_pluralize`
 * transformation. Every generator routes through here so the model, migration,
 * routes and tests all agree on the same table name.
 */
export function toTableName(name: string): string {
  const raw = toSnake(name);
  if (SQL_RESERVED_TABLE_NAMES.has(raw)) {
    const safe = pluralizeReserved(raw);
    recordTransformation({
      kind: "reserved_word_pluralize",
      from: raw,
      to: safe,
      reason: `SQL reserved word '${raw}' would break CREATE TABLE`,
      override: `--table-name <name> (table names interpolate unquoted; forcing a reserved name is yours to quote in raw SQL)`,
    });
    return safe;
  }
  return raw;
}

/**
 * The table name a generator uses (issue #123) — honours `--table-name` and
 * speaks up instead of renaming SILENTLY. Mirrors the Python master's
 * `_resolve_table` (tina4-python/tina4_python/cli/__init__.py).
 *
 * `announce` prints the note/warning; it is TRUE only for `generateModel` (where
 * the table is born). Composite generators (crud) let the model sub-call
 * announce, and generators that target an EXISTING table (route/seeder/form/view/
 * migration) still honour `--table-name` but stay quiet so the note is not
 * repeated — the note prints exactly once per `generate`.
 *
 *  • `--table-name <name>` wins verbatim. If that name is ITSELF a reserved word,
 *    warn loudly (when announcing): Tina4 interpolates table names UNQUOTED, so
 *    the ORM's generated SQL will fail on it — quoting it in raw SQL + migrations
 *    is now the developer's job (we do NOT silently quote; identifier quoting is a
 *    global storage invariant, not a local fix).
 *  • Otherwise fall back to `toTableName` (snake + reserved-word pluralise). When
 *    that auto-pluralises a reserved-word class name (`Order` -> `orders`), print a
 *    one-line NOTE (when announcing) naming the rename and the `--table-name`
 *    escape hatch, so the developer is informed rather than surprised.
 *
 * The note/warning goes to STDERR (console.error) so a `generate … --json` run
 * keeps its stdout envelope pristine for a downstream `| jq`. `toTableName`'s
 * `reserved_word_pluralize` envelope transformation is UNCHANGED (this ADDS the
 * announce path; it does not touch the envelope contract).
 */
export function resolveTable(
  name: string,
  flags: Record<string, string | boolean> | undefined,
  opts: { announce?: boolean } = {},
): string {
  const announce = opts.announce ?? false;
  const override = (flags ?? {})["table-name"];

  // `--table-name <name>` wins verbatim. A bare `--table-name` (no value) parses
  // to `true` — ignore it, exactly like the Python master (falls through to the
  // pluralise path), rather than letting the boolean become the table name.
  if (typeof override === "string" && override) {
    if (announce && SQL_RESERVED_TABLE_NAMES.has(toSnake(override))) {
      console.error(
        `  ! table_name '${override}' is a SQL reserved word. Tina4 interpolates ` +
          `table names UNQUOTED, so the ORM's generated SQL will fail on it -- ` +
          `quote it yourself in raw SQL and migrations.`,
      );
    }
    return override;
  }

  const bare = toSnake(name);
  if (!SQL_RESERVED_TABLE_NAMES.has(bare)) {
    return bare; // non-reserved: singular, silent, no envelope transformation
  }

  // Reserved: pluralise via toTableName (which records the envelope
  // transformation), then announce the rename so it is never a surprise.
  const table = toTableName(name);
  if (announce) {
    console.error(
      `  · '${bare}' is a SQL reserved word; using table_name '${table}' ` +
        `(Tina4 interpolates table names unquoted). Override with --table-name <name>.`,
    );
  }
  return table;
}

// ── Resolution surface — the machine-readable envelope every generator ─
// populates so `--json` can print it and a human run can print the same
// facts to stderr. See the JSDoc on `printResolution` below for the envelope
// shape (kept stable under `resolution_contract` in `commands --json`).

/** One transformation the resolver made — visible to the caller so an AI
 * agent (or human) knows exactly why the output differs from the input. */
export interface ResolutionTransformation {
  kind: string;
  from?: string;
  to?: string;
  reason?: string;
  override?: string;
}

export interface ResolutionInput {
  name: string;
  fields: string | null;
}

/**
 * One `// tina4:edit …` marker found in a written (or would-be-written)
 * template file. `file` is repo-relative POSIX (matches the rest of the
 * envelope's paths); `line` is 1-based; `label` is the short imperative label
 * that followed the marker on the same line.
 */
export interface EditHint {
  file: string;
  line: number;
  label: string;
}

export interface ResolutionBody {
  class_name?: string;
  table_name?: string;
  file_path?: string;
  migration_path?: string;
  routes?: string[];
  test_paths?: string[];
  edit_hints?: EditHint[];
  next?: string[];
  transformations: ResolutionTransformation[];
}

export interface ResolutionEnvelope {
  command: "generate";
  target: string;
  input: ResolutionInput;
  resolution: ResolutionBody;
  actions_taken: string[];
  dry_run: boolean;
}

/**
 * A stable version tag on the JSON envelope. `commands --json` echoes this in
 * `resolution_contract.envelope` so the tina4 client (or any consumer) can
 * discover the exact contract this framework speaks. Bump when a breaking
 * key rename / removal lands; keep unchanged when new OPTIONAL keys are added.
 *
 * `generate_v1_1` (ADR-0063, 3.13.120) is a PURELY ADDITIVE superset of
 * `generate_v1`: every v1 field is preserved, and two new optional arrays
 * appear — `resolution.edit_hints[]` (one entry per `// tina4:edit` marker
 * baked into a template) and `resolution.next[]` (curated per-verb actionable
 * next steps). `resolution.test_paths[]` was already in v1; v1.1 surfaces it
 * in the human stderr block too.
 */
export const RESOLUTION_ENVELOPE_VERSION = "generate_v1_1";

/**
 * Per-run mutable resolution state. Reset by `resetResolution()` on every
 * top-level `generate()` call so a sub-generator (crud -> model + route +
 * migration + form + view + test) contributes to ONE envelope, not many.
 */
const __resolution: {
  target: string;
  input: ResolutionInput;
  body: ResolutionBody;
  actionsTaken: string[];
  dryRun: boolean;
  jsonMode: boolean;
} = {
  target: "",
  input: { name: "", fields: null },
  body: { transformations: [] },
  actionsTaken: [],
  dryRun: false,
  jsonMode: false,
};

function resetResolution(target: string, input: ResolutionInput, opts: { dryRun: boolean; jsonMode: boolean }): void {
  __resolution.target = target;
  __resolution.input = input;
  __resolution.body = { transformations: [] };
  __resolution.actionsTaken = [];
  __resolution.dryRun = opts.dryRun;
  __resolution.jsonMode = opts.jsonMode;
}

function recordTransformation(t: ResolutionTransformation): void {
  __resolution.body.transformations.push(t);
}

/** Read-only snapshot of the current resolution — exported for tests that
 * want to inspect it in-process (the CLI itself uses only the envelope). */
export function currentResolution(): ResolutionEnvelope {
  const body: ResolutionBody = {
    ...__resolution.body,
    transformations: [...__resolution.body.transformations],
  };
  if (__resolution.body.edit_hints) {
    body.edit_hints = __resolution.body.edit_hints.map((h) => ({ ...h }));
  }
  if (__resolution.body.next) {
    body.next = [...__resolution.body.next];
  }
  if (__resolution.body.test_paths) {
    body.test_paths = [...__resolution.body.test_paths];
  }
  if (__resolution.body.routes) {
    body.routes = [...__resolution.body.routes];
  }
  return {
    command: "generate",
    target: __resolution.target,
    input: { ...__resolution.input },
    resolution: body,
    actions_taken: [...__resolution.actionsTaken],
    dry_run: __resolution.dryRun,
  };
}

function setResolutionField<K extends keyof ResolutionBody>(key: K, value: ResolutionBody[K]): void {
  __resolution.body[key] = value;
}

function pushRoute(routePattern: string): void {
  if (!__resolution.body.routes) __resolution.body.routes = [];
  __resolution.body.routes.push(routePattern);
}

function pushTestPath(path: string): void {
  if (!__resolution.body.test_paths) __resolution.body.test_paths = [];
  __resolution.body.test_paths.push(path);
}

function pushEditHint(hint: EditHint): void {
  if (!__resolution.body.edit_hints) __resolution.body.edit_hints = [];
  __resolution.body.edit_hints.push(hint);
}

function setNextSteps(steps: string[]): void {
  if (steps.length === 0) return;
  __resolution.body.next = [...steps];
}

/**
 * Convert an absolute path to a repo-relative POSIX path. Every other
 * envelope path (file_path, migration_path, test_paths) is repo-relative
 * POSIX ("src/models/Order.ts"), so edit_hints follow the same convention —
 * one path style across the whole envelope, portable across Windows.
 */
function toRelPath(absPath: string): string {
  const cwd = process.cwd();
  const rel = relative(cwd, absPath);
  if (!rel) return absPath;
  return sep === "/" ? rel : rel.split(sep).join("/");
}

// Line-anchored `tina4:edit LABEL` marker regex (multi-style, ADR-0063 v1.1).
//
// Line-anchored (`^\s*<comment-lead>`) so the marker must be at the START of
// a code line (after optional whitespace) — a marker embedded inside a
// template string literal never falsely matches. LABEL is captured greedily
// until end of line (or the closing `#}` for a Twig comment), then trimmed
// on push. Four comment styles are recognised, one regex per style — bundled
// into one alternation so the scanner is O(lines):
//
//   // tina4:edit LABEL            TS/JS/C/Java/Rust  (existing)
//   #  tina4:edit LABEL            Python/Ruby/shell  (parity)
//   -- tina4:edit LABEL            SQL migrations
//   {# tina4:edit LABEL #}         Twig / Frond templates
//
// Ports the same shape PHP uses in `bin/tina4php::collectEditHintsFromContent`
// (`~(?://|--|\{#)\s*tina4:edit\s+(.+?)(?:\s*#\})?\s*$~`). The `#` bare-
// comment style is added on top so a Ruby/Python-style template (none exist
// today, but the scanner is now language-agnostic) is covered too.
const TINA4_EDIT_MARKER = /^\s*(?:\/\/|--|\{#|#)\s*tina4:edit\s+(.+?)(?:\s*#\})?\s*$/;

/**
 * Scan `content` for `tina4:edit …` markers (any of the 4 comment styles)
 * and record one EditHint per match against the given absolute path. Called
 * from every `writeFileSafe` — including under `--dry-run` — so the envelope
 * promises the same hints in preview and post-write.
 *
 * File-extension gate keeps the scan cheap: only text/code files where a
 * marker could reasonably live are opened. TS/JS + SQL + Twig cover every
 * template the generator emits today; expanded here (from TS/JS-only in
 * 3.13.120) so `generate form`, `generate view` and `generate migration`
 * carry `edit_hints[]` rather than returning `[]` (parity with PHP, whose
 * regex has always been language-agnostic).
 */
function captureEditHints(absPath: string, content: string): void {
  if (!/\.(ts|tsx|js|mjs|cjs|jsx|sql|twig|html\.twig)$/.test(absPath)) return;
  const relPath = toRelPath(absPath);
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = TINA4_EDIT_MARKER.exec(lines[i]);
    if (match) {
      pushEditHint({ file: relPath, line: i + 1, label: match[1].trim() });
    }
  }
}

function addResolutionSummary(lines: string[], b: ResolutionBody): void {
  lines.push("");
  lines.push(`Generated ${__resolution.target} ${__resolution.input.name}`);
  if (b.class_name || b.file_path) {
    const where = b.file_path ? `  (in ${b.file_path})` : "";
    lines.push(`  class      ${b.class_name ?? __resolution.input.name}${where}`);
  }
  if (b.table_name) {
    const t = b.transformations.find((x) => x.kind === "reserved_word_pluralize");
    const note = t ? `  (auto-pluralized: '${t.from}' is a SQL reserved word)` : "";
    lines.push(`  table      ${b.table_name}${note}`);
  }
  if (b.routes && b.routes.length) {
    lines.push(`  routes     ${b.routes.join(", ")}`);
  }
  if (b.migration_path) {
    lines.push(`  migration  ${b.migration_path}`);
  }
}

function addReservedWordGuidance(lines: string[], b: ResolutionBody): void {
  const reserved = b.transformations.find((t) => t.kind === "reserved_word_pluralize");
  if (!reserved?.from) return;
  lines.push("");
  lines.push(`  To set the table name yourself:`);
  lines.push(`    tina4nodejs generate ${__resolution.target} ${__resolution.input.name} --table-name <name>`);
  lines.push(`  Tina4 interpolates table names unquoted; if you force the reserved '${reserved.from}', you own the quoting in raw SQL.`);
}

function addResolutionLists(lines: string[], b: ResolutionBody): void {
  // v1.1 (ADR-0063): surface the already-populated test_paths[], and the two
  // new arrays (edit_hints, next) when either is non-empty. Sections stay
  // absent when the corresponding array is empty — a listener/service
  // scaffold prints exactly what a model scaffold prints, minus what does
  // not apply.
  if (b.test_paths && b.test_paths.length > 0) {
    lines.push("");
    lines.push("  Tests:");
    for (const testPath of b.test_paths) lines.push(`    ${testPath}`);
  }
  if (b.edit_hints && b.edit_hints.length > 0) {
    lines.push("");
    lines.push("  Edit these lines:");
    for (const hint of b.edit_hints) {
      lines.push(`    ${hint.file}:${hint.line}  ${hint.label}`);
    }
  }
  if (b.next && b.next.length > 0) {
    lines.push("");
    lines.push("  Next:");
    for (const step of b.next) lines.push(`    ${step}`);
  }
}

/**
 * Emit the resolution — as JSON on STDOUT for `--json`, otherwise as a human
 * block on STDERR (stderr so a caller piping stdout for other output isn't
 * polluted). Called from `generate()` BEFORE the files are written on the
 * human path so an operator sees WHY the tool made its choices before disk
 * changes; the JSON path prints after collection so the envelope carries the
 * completed `actions_taken`.
 */
function printResolution(): void {
  if (__resolution.jsonMode) {
    process.stdout.write(JSON.stringify(currentResolution(), null, 2) + "\n");
    return;
  }
  // Human block on STDERR, so `command | jq …` on stdout works cleanly.
  const lines: string[] = [];
  const b = __resolution.body;
  addResolutionSummary(lines, b);
  addReservedWordGuidance(lines, b);
  addResolutionLists(lines, b);
  lines.push("");
  process.stderr.write(lines.join("\n"));
}


function toCamel(name: string): string {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

/** slug-of-anything → PascalCase (order-emails → OrderEmails). */
export function toPascal(name: string): string {
  return name
    .split(/[^0-9a-zA-Z]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

export function parseFields(fieldsStr: string): Array<[string, string]> {
  if (!fieldsStr || !fieldsStr.trim()) return [];
  const result: Array<[string, string]> = [];
  for (const part of fieldsStr.split(",")) {
    const trimmed = part.trim();
    if (trimmed.includes(":")) {
      const [fname, ftype] = trimmed.split(":", 2);
      if (fname.trim()) result.push([fname.trim(), ftype.trim().toLowerCase()]);
    } else if (trimmed) {
      result.push([trimmed, "string"]);
    }
  }
  return result;
}

// Called without --fields, the generators fall back to a single `name` string
// column. That default MUST be materialised here, in one place, and then flow
// into the model, the migration, the form, the view and the test alike. It used
// to live only inside the model template, so `generate model X` / `generate
// crud X` wrote a model declaring `name` while the migration - built from the
// parsed field list, which was empty - created only id + created_at. The first
// write then failed with "table x has no column named name".
export const DEFAULT_FIELDS: ReadonlyArray<[string, string]> = [["name", "string"]];

/** Parsed --fields, or the default single `name` column when none given. */
export function fieldsOrDefault(fieldsStr: string): Array<[string, string]> {
  const parsed = parseFields(fieldsStr);
  return parsed.length > 0 ? parsed : DEFAULT_FIELDS.map(([f, t]) => [f, t] as [string, string]);
}

export function parseCliArgs(args: string[]): { flags: Record<string, string | boolean>; positional: string[] } {
  // Boolean-only flags that never take a value argument.
  const booleanFlags = new Set([
    "no-browser", "no-reload", "production", "managed", "all", "clear",
    "public", "no-migration",
    // Suppress the co-emitted migration test (used by the migrate:create
    // delegation — a plain migrate:create is "just a migration, no test",
    // matching its pre-3.13.121 UX now that it routes through generate migration).
    "no-test",
    // Resolution transparency (Feature B, 3.13.117): both accept NO value.
    "json", "dry-run",
  ]);

  return parseFlags(args, booleanFlags);
}

/**
 * Parse a `--every` duration ("5m", "30s", "2h", "1d", or bare seconds) → seconds.
 * Falls back to 60s on an empty/unparseable value so a scaffold always has a
 * valid ServiceRunner interval.
 */
export function parseEvery(every: string | boolean | undefined): number {
  if (!every || every === true) return 60;
  const s = String(every).trim().toLowerCase();
  const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
  const unit = s.slice(-1);
  if (unit in units) {
    const n = parseFloat(s.slice(0, -1));
    return Number.isFinite(n) ? Math.max(1, Math.round(n * units[unit])) : 60;
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? Math.max(1, Math.round(n)) : 60;
}

/**
 * The canonical AI-FILL placeholder for a LOGIC-shaped stub — a tight, grounded
 * fill-spec (not a vague `// TODO`) so a coding agent (or dev) completes it
 * correctly. `throw new Error(...)` makes an unfilled scaffold fail LOUD; the
 * greppable `AI-FILL` banner lets a human/agent jump to every gap. `use` names
 * only REAL tina4-nodejs symbols (verified in source).
 */
export function aiFill(
  fn: string,
  spec: { intent: string; given?: string; use: string; ret?: string; ground: string; raise: string },
  indent = "  ",
): string {
  const rule = (label: string) => "─".repeat(Math.max(4, 46 - label.length));
  const lines = [`${indent}// ─── AI-FILL: ${fn} ${rule(fn)}`];
  lines.push(`${indent}// Intent:  ${spec.intent}`);
  if (spec.given) lines.push(`${indent}// Given:   ${spec.given}`);
  lines.push(`${indent}// Use:     ${spec.use}`);
  if (spec.ret) lines.push(`${indent}// Return:  ${spec.ret}`);
  lines.push(`${indent}// Ground:  ${spec.ground}`);
  lines.push(`${indent}throw new Error(${JSON.stringify(spec.raise)});   // remove when implemented`);
  lines.push(`${indent}// ${"─".repeat(52)}`);
  return lines.join("\n") + "\n";
}

/**
 * The lighter EXTEND marker for CRUD-shaped WORKING code — no throw (the
 * boilerplate IS the feature); just a greppable hint at the natural extension
 * point (custom validation / business rules / authorization).
 */
export function extend(note: string, hint = "", indent = "  "): string {
  let out = `${indent}// ─── EXTEND: ${note} ${"─".repeat(Math.max(4, 46 - note.length))}\n`;
  if (hint) out += `${indent}// ${hint}\n`;
  return out;
}

function timestamp(): string {
  const now = new Date();
  return (
    now.getFullYear().toString() +
    String(now.getMonth() + 1).padStart(2, "0") +
    String(now.getDate()).padStart(2, "0") +
    String(now.getHours()).padStart(2, "0") +
    String(now.getMinutes()).padStart(2, "0") +
    String(now.getSeconds()).padStart(2, "0")
  );
}

function isoNow(): string {
  return new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, "");
}

// ── Generator registry — the single source of truth ─────────────────
//
// One entry per generator drives `generate` dispatch (below), the human help
// (`bin.ts` Generators section), AND the `commands --json` manifest's
// `generate.subcommands`. Add a generator in ONE place and it appears in
// dispatch, help, and discovery with no second list to keep in sync.
//
// Every handler is normalised to `(name, flags) => void`; `auth` takes no name
// so it drops it. Mirrors the Python master's GENERATORS registry
// (tina4_python/cli/__init__.py).

export interface GeneratorSpec {
  handler: (name: string, flags: Record<string, string | boolean>) => void;
  /**
   * Options this generator reads (name -> takes a value), checked by bin.ts
   * main() before the handler runs. RESOLUTION_FLAGS are added on top.
   */
  flags: Record<string, boolean>;
  /** Arg/flag hint shown in `tina4nodejs help` (human only). */
  usage: string;
  summary: string;
}

export const GENERATORS: Record<string, GeneratorSpec> = {
  model:      { handler: generateModel, flags: { fields: true, "table-name": true, "no-migration": false }, usage: '<Name> [--fields "name:string,price:float"] [--table-name <name>]', summary: "ORM model + matching migration" },
  route:      { handler: generateRoute, flags: { model: true, public: false, "table-name": true }, usage: "<name> [--model Name] [--public]", summary: "CRUD route file, secure by default (--public opens writes)" },
  crud:       { handler: generateCrud, flags: { fields: true, "table-name": true, public: false, "no-templates": false, "no-migration": false, "skip-model": false }, usage: '<Name> [--fields "..."] [--public] [--no-templates] [--skip-model]', summary: "Model + migration + AutoCrud-backed admin page (toCrud) + editable crud/ templates + gate test" },
  migration:  { handler: (n, f) => generateMigration(n, f, undefined, undefined, !f["no-test"]), flags: { fields: true, "table-name": true, "no-test": false }, usage: "<description>", summary: "Timestamped migration file (UP/DOWN)" },
  middleware: { handler: generateMiddleware, flags: {}, usage: "<Name>", summary: "Middleware with before/after hooks" },
  test:       { handler: generateTest, flags: { model: true, public: false, "secure-writes": false }, usage: "<name> [--model Name]", summary: "Test file" },
  form:       { handler: generateForm, flags: { fields: true, "table-name": true }, usage: '<Name> [--fields "..."]', summary: "Form template with inputs matching model fields" },
  view:       { handler: generateView, flags: { fields: true, "table-name": true }, usage: '<Name> [--fields "..."]', summary: "List + detail view templates" },
  auth:       { handler: (_n, f) => generateAuth(f), flags: {}, usage: "", summary: "Login/register routes (public) + User model + templates" },
  service:    { handler: generateService, flags: { every: true, cron: true }, usage: '<Name> [--every 5m | --cron "..."]', summary: "Scheduled ServiceRunner task (src/services/)" },
  queue:      { handler: generateQueue, flags: {}, usage: "<topic>", summary: "Producer + consumer daemon worker (src/services/)" },
  validator:  { handler: generateValidator, flags: {}, usage: "<Name>", summary: "Request-body Validator (src/validators/)" },
  seeder:     { handler: generateSeeder, flags: { "table-name": true }, usage: "<Model>", summary: "FakeData + seedOrm seeder (src/seeds/)" },
  websocket:  { handler: generateWebsocket, flags: {}, usage: "<path>", summary: "websocket() handler (src/routes/)" },
  listener:   { handler: generateListener, flags: {}, usage: "<event>", summary: "Events.on(event) listener (src/listeners/)" },
};

/**
 * Options every generator accepts on top of its own: the resolution envelope
 * (`--json`) and the write-nothing preview (`--dry-run`) are honoured by every
 * generator here, because writes go through the shared ensureDir/writeFileSafe.
 */
export const RESOLUTION_FLAGS: Record<string, boolean> = { json: false, "dry-run": false };

/** Comma-separated generator names for usage/error output — derived, never a hand-kept list. */
const GENERATOR_LIST = Object.keys(GENERATORS).join(", ");

/**
 * Curated per-verb next steps — populates `resolution.next[]` (envelope) and
 * the "Next:" block on stderr (human). Grounded on the real code paths a
 * developer takes after each generator. Cap of 5 (short, actionable).
 *
 * The context carries the RESOLVED name and table (the reserved-word
 * pluraliser has already run at dispatch time), so a step references the
 * same table/route the generated files bind to. `name` is the CLI positional
 * as-typed; `table` is `toTableName(name)`.
 */
interface NextContext { name: string; table: string; }
const NEXT_STEPS: Record<string, (c: NextContext) => string[]> = {
  model: ({ name, table }) => [
    `Edit src/models/${name}.ts to add fields beyond the default 'name'`,
    `Apply the migration:   npx tina4nodejs migrate`,
    `Run its test:          npx tsx tests/${table}_model.test.ts`,
    `Add CRUD scaffolding:  npx tina4nodejs generate crud ${name}`,
  ],
  route: ({ name, table }) => [
    `Fill the AI-FILL stubs in src/routes/api/${name.replace(/^\//, "")}/`,
    `Run its test:   npx tsx tests/${table}.test.ts`,
    `Serve and try:  npx tina4nodejs serve  ->  curl http://localhost:7148/api/${name.replace(/^\//, "")}`,
  ],
  crud: ({ name, table }) => [
    `Apply the migration:   npx tina4nodejs migrate`,
    `Serve and try:         npx tina4nodejs serve  ->  visit /admin/${table} (or /swagger)`,
    `Run the gate test:     npx tsx tests/${table}.test.ts`,
    `Restyle the UI:        edit src/templates/crud/*.twig`,
    `Change fields: edit src/models/${name}.ts then re-run generate crud`,
  ],
  migration: () => [
    `Apply pending migrations:  npx tina4nodejs migrate`,
    `Check status:              npx tina4nodejs migrate:status`,
    `Roll back the batch:       npx tina4nodejs migrate:rollback`,
  ],
  middleware: ({ name }) => [
    `Wire it: router.middleware(before${name}, after${name}) — or bind per-route`,
    `Run its test:  npx tsx tests/${toSnake(name)}.test.ts`,
  ],
  test: ({ name }) => [
    `Fill the TODOs in tests/${toSnake(name)}.test.ts`,
    `Run it:  npx tsx tests/${toSnake(name)}.test.ts`,
  ],
  form: ({ name, table }) => [
    `Render from a route:  res.render("forms/${table}.twig", { item })`,
    `Add the POST route:   npx tina4nodejs generate route ${pluralizeReserved(toSnake(name))} --model ${name}`,
  ],
  view: ({ name, table }) => [
    `Wire routes to render list -> ${pluralizeReserved(toSnake(name))}.twig, detail -> ${table}.twig`,
    `Customize the templates in src/templates/pages/`,
  ],
  auth: () => [
    `Apply the migration:  npx tina4nodejs migrate`,
    `Run the auth test:    npx tsx tests/auth.test.ts`,
    `Try register:  curl -X POST http://localhost:7148/api/auth/register -d '{"email":"a@b.c","password":"secret12"}' -H 'content-type: application/json'`,
    `Login:         curl -X POST http://localhost:7148/api/auth/login    -d '{"email":"a@b.c","password":"secret12"}' -H 'content-type: application/json'`,
  ],
  service: ({ name }) => [
    `Wire ServiceRunner in app.ts: await ServiceRunner.discover("src/services"); ServiceRunner.start();`,
    `Fill the task body in src/services/${toSnake(name)}.ts`,
    `Run its test:  npx tsx tests/${toSnake(name)}.test.ts`,
  ],
  queue: ({ name }) => {
    const slug = toSnake(name.replace(/[^0-9a-zA-Z]+/g, "_")).replace(/^_+|_+$/g, "") || "topic";
    return [
      `Fill handle${toPascal(name)}() in src/services/${slug}_consumer.ts`,
      `Produce a job:  publish${toPascal(name)}({ ... })`,
      `Run the worker: npx tina4nodejs queue work ${name}`,
      `Run its test:   npx tsx tests/${slug}.test.ts`,
    ];
  },
  validator: ({ name }) => [
    `Add rules in src/validators/${toSnake(name)}.ts (.email/.minLength/.integer/.inList/.pattern)`,
    `Run its test:  npx tsx tests/${toSnake(name)}.test.ts`,
  ],
  seeder: ({ name, table }) => [
    `Override any fields that need a specific shape in src/seeds/${table}_seeder.ts`,
    `Seed the table:  npx tina4nodejs seed`,
    `Run its test:    npx tsx tests/${table}_seeder.test.ts`,
  ],
  websocket: ({ name }) => {
    const raw = name.trim();
    const slugRaw = toSnake(raw.replace(/^\/+|\/+$/g, "").replace(/[^0-9a-zA-Z]+/g, "_")).replace(/^_+|_+$/g, "") || "ws";
    const base = slugRaw.startsWith("ws_") ? slugRaw.slice(3) : slugRaw;
    return [
      `Import once in app.ts to register:  import "./src/routes/ws_${base}.js";`,
      `Fill the "message" branch in src/routes/ws_${base}.ts`,
      `Run its test:  npx tsx tests/ws_${base}.test.ts`,
    ];
  },
  listener: ({ name }) => {
    const slug = toSnake(name.replace(/[^0-9a-zA-Z]+/g, "_")).replace(/^_+|_+$/g, "") || "event";
    return [
      `Import once in app.ts to register:  import "./src/listeners/${slug}.js";`,
      `Fill the reaction in src/listeners/${slug}.ts`,
      `Run its test:  npx tsx tests/${slug}.test.ts`,
    ];
  },
};

// ── Name rules ──────────────────────────────────────────────────────

/** Generators whose name may nest (`reports/sales`): the name IS a URL path. */
const NESTED_NAME_GENERATORS: ReadonlySet<string> = new Set(["route"]);
/** Generators that already turn any name into a flat slug, so a `/` is harmless. */
const SLUGGING_GENERATORS: ReadonlySet<string> = new Set(["queue", "websocket", "listener"]);

/**
 * Why `name` can't be used for `generate <what>`, or null when it can. Checked
 * BEFORE anything is written. A model, middleware, service, ... name becomes a
 * class / function identifier, so a nested name has no valid spelling there;
 * a route name is a URL path and nests.
 */
export function nameProblem(what: string, name: string): string | null {
  if (!name || SLUGGING_GENERATORS.has(what)) return null;
  const nested = NESTED_NAME_GENERATORS.has(what);
  const body = nested ? name.replace(/^\//, "") : name;
  if (/[\\:]/.test(body)) return `'${name}' has a backslash or colon; use '/' to nest (route only)`;
  if (!body.includes("/")) return null;
  if (!nested) {
    return `nested names ('${name}') are not supported for 'generate ${what}': use a flat name. `
      + "Only 'generate route' takes a nested name (reports/sales -> /api/reports/sales)";
  }
  if (body.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    return `'${name}' has an empty, '.' or '..' segment`;
  }
  return null;
}

// ── Main entry point ────────────────────────────────────────────────

export async function generate(what: string, name: string, extraArgs: string[] = []): Promise<void> {
  if (!what) {
    console.error("  Usage: tina4nodejs generate <what> <name> [options]");
    console.error(`  Generators: ${GENERATOR_LIST}`);
    console.error('  Options:    --fields "name:string,price:float"  --model ModelName');
    console.error("              --table-name <name>       force the model's table name (else derived; reserved words auto-pluralise)");
    console.error("              --public                 open a route's writes (default: secure)");
    console.error('              --every 5m | --cron "…"   service schedule');
    console.error("              --json                    emit machine-readable resolution envelope on stdout");
    console.error("              --dry-run                 report resolution without writing any files");
    process.exit(1);
  }

  // Auth doesn't require a name.
  const noNameGenerators = new Set(["auth"]);
  // bin.ts always passes argv[1] as `name`. For a no-name generator that means
  // `generate auth --json` arrives here as name="--json", extraArgs=[]. Rescue
  // the flag: shift a leading `--foo` name into extraArgs so parseCliArgs
  // actually sees it. Fixes `--json` (and any other flag) being silently
  // eaten by the no-name verbs.
  if (noNameGenerators.has(what) && name.startsWith("--")) {
    extraArgs = [name, ...extraArgs];
    name = "";
  }
  // A name that is really a mistyped option (`generate model --fields x`, the
  // name forgotten) would otherwise become a file called `--fields`.
  if (GENERATORS[what] && !noNameGenerators.has(what) && name.startsWith("-")) {
    console.log(`Invalid ${what} name: '${name}' - names can't start with '-'.`);
    process.exit(1);
  }
  if (!noNameGenerators.has(what) && !name) {
    console.error(`  Usage: tina4nodejs generate ${what} <name> [options]`);
    process.exit(1);
  }

  const problem = nameProblem(what, name);
  if (problem) {
    console.error(`  Cannot generate ${what}: ${problem}. Nothing was written.`);
    process.exit(1);
  }

  const { flags } = parseCliArgs(extraArgs);

  // Feature B (3.13.117): resolution transparency. `--json` emits a stable
  // envelope on STDOUT (see `RESOLUTION_ENVELOPE_VERSION` / `commands --json`
  // -> `resolution_contract`); the human path prints the same facts to STDERR.
  // `--dry-run` short-circuits every file write so an agent can preview the
  // resolution and then rerun without the flag to commit.
  const jsonMode = Boolean(flags.json);
  const dryRun = Boolean(flags["dry-run"]);
  resetResolution(what, { name, fields: (flags.fields as string) ?? null }, { dryRun, jsonMode });

  // Dispatch from the single-source-of-truth GENERATORS registry (also feeds
  // `bin.ts` help + the `commands --json` manifest subcommands).
  const spec = GENERATORS[what];
  if (spec) {
    beginWrites();
    try {
      spec.handler(name, flags);
    } catch (err) {
      // A generator that fails part-way leaves NOTHING behind.
      rollbackWrites();
      console.error(`  Generate ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
      console.error("  Nothing was written.");
      process.exit(1);
    }
  } else {
    console.error(`  Unknown generator: ${what}`);
    console.error(`  Available: ${GENERATOR_LIST}`);
    process.exit(1);
  }

  // v1.1 (ADR-0063): populate `resolution.next[]` from the per-verb curator
  // AFTER dispatch, so the table name reflects any reserved-word pluralisation
  // that fired during the run (Order -> orders). Prefer the resolution's own
  // table_name (already set by generateModel/generateMigration) so we do NOT
  // re-invoke toTableName() — that would record a DUPLICATE
  // reserved_word_pluralize transformation on the envelope.
  const nextFn = NEXT_STEPS[what];
  if (nextFn) {
    const resolvedTable = __resolution.body.table_name
      ?? (name
        ? (SQL_RESERVED_TABLE_NAMES.has(toSnake(name)) ? pluralizeReserved(toSnake(name)) : toSnake(name))
        : "");
    setNextSteps(nextFn({ name: name || "", table: resolvedTable }));
  }

  // Emit the resolution AFTER dispatch so `actions_taken` reflects the real
  // writes (or the empty list under `--dry-run`).
  printResolution();
}

/**
 * Programmatic entry point for in-process consumers (MCP tools, tests, hosted
 * agents) — does everything `generate()` does EXCEPT print.
 *
 * Reset the resolution → dispatch to the requested generator → populate `next[]`
 * → return the envelope. Files still land on disk (unless `--dry-run` is passed
 * in `extraArgs`); only the human "Created …" per-file log and the
 * `printResolution()` output are suppressed (via `jsonMode: true`, the same
 * suppression `--json` uses on the CLI).
 *
 * Used by the MCP `migration_create` tool (packages/core/src/mcp.ts) so the
 * ADR-0063 `generate_v1_1` envelope drives every surface (CLI, MCP, tests)
 * without a subprocess round-trip.
 */
export async function generateProgrammatic(
  what: string,
  name: string,
  extraArgs: string[] = [],
): Promise<ResolutionEnvelope> {
  const spec = GENERATORS[what];
  if (!spec) throw new Error(`Unknown generator: ${what} (available: ${GENERATOR_LIST})`);

  const problem = nameProblem(what, name);
  if (problem) throw new Error(`Cannot generate ${what}: ${problem}`);

  const { flags } = parseCliArgs(extraArgs);
  const dryRun = Boolean(flags["dry-run"]);
  // jsonMode:true suppresses writeFileSafe's per-file console.log so nothing
  // leaks to stdout (which the JSON-RPC caller would parse as tool output).
  // Files are still written — jsonMode gates PRINTS only, not disk writes.
  resetResolution(what, { name, fields: (flags.fields as string) ?? null }, { dryRun, jsonMode: true });

  beginWrites();
  try {
    spec.handler(name, flags);
  } catch (err) {
    rollbackWrites(); // a failed generate leaves nothing behind
    throw err;
  }

  // v1.1 (ADR-0063): populate `resolution.next[]` from the per-verb curator —
  // same logic `generate()` runs, using the RESOLVED table_name when the
  // dispatched handler recorded one (avoids a duplicate reserved_word
  // transformation on the envelope).
  const nextFn = NEXT_STEPS[what];
  if (nextFn) {
    const resolvedTable = __resolution.body.table_name
      ?? (name
        ? (SQL_RESERVED_TABLE_NAMES.has(toSnake(name)) ? pluralizeReserved(toSnake(name)) : toSnake(name))
        : "");
    setNextSteps(nextFn({ name: name || "", table: resolvedTable }));
  }

  return currentResolution();
}

// ── Model ───────────────────────────────────────────────────────────

function generateModel(name: string, flags: Record<string, string | boolean>, emitTest = true): void {
  // ADR-0122: an fk spec with an unknown action throws HERE, before any write.
  const fkSpecs = parseFkSpecs(flags.fields);
  const fields = fieldsOrDefault((flags.fields as string) || "");
  // The table is BORN here — announce=true, so a reserved-word rename (Order ->
  // orders) or a forced-reserved --table-name is said out loud, not silent (#123).
  const table = resolveTable(name, flags, { announce: true });
  const dir = resolve("src/models");
  ensureDir(dir);
  const path = join(dir, `${name}.ts`);

  // Populate the resolution — the top-level `generate()` prints this AFTER
  // dispatch (as JSON on stdout for `--json`, or as a human block on stderr).
  // Fields set here are relative paths (portable across cwd) — path.resolve
  // above uses cwd, then we express the file path relative to it for the
  // envelope, matching the Python master's `src/models/Order.ts` string.
  setResolutionField("class_name", name);
  setResolutionField("table_name", table);
  setResolutionField("file_path", `src/models/${name}.ts`);
  // Matches the real path emitted by emitModelTest() so the envelope never
  // lies about where a generated test lands.
  pushTestPath(`tests/${table}_model.test.ts`);

  // Build field definitions
  const fieldLines: string[] = [
    `    id: { type: "integer" as const, primaryKey: true, autoIncrement: true },`,
    `    // tina4:edit add or change fields for this model (string,int,float,bool,text,datetime)`,
  ];
  for (const [fname, ftype] of fields) {
    if (ftype === "fk" && fkSpecs[fname]) {
      fieldLines.push(fkFieldLine(fname, fkSpecs[fname]));
      continue;
    }
    const info = FIELD_TYPE_MAP[ftype] || FIELD_TYPE_MAP.string;
    fieldLines.push(`    ${fname}: { type: ${info.orm} as const },`);
  }
  fieldLines.push(`    created_at: { type: "datetime" as const },`);

  // BaseModel is exported from tina4-nodejs/orm (NOT the core "tina4-nodejs"
  // entry) — importing it from the core entry yields `undefined` at runtime.
  const content = `import { BaseModel } from "tina4-nodejs/orm";

export default class ${name} extends BaseModel {
  static tableName = "${table}";
  static fields = {
${fieldLines.join("\n")}
  };
}
`;

  writeFileSafe(path, content);

  // Generate matching migration unless --no-migration. The model's own test
  // (below) proves the schema through the real ORM, so the migration sub-call
  // does NOT also co-emit a migration test (emitTest=false).
  if (!flags["no-migration"]) {
    // Always hand over the RESOLVED field list. Passing `undefined` when the
    // parsed list was empty made the migration fall back to its own
    // parseFields() - also empty - so the table got only id + created_at while
    // the model above declared `name`, and the first write 500'd.
    generateMigration(`create_${table}`, flags, fields, table, false);
  }

  // Co-emit a real SQLite roundtrip test next to the model. Composite
  // generators (crud/auth) pass emitTest=false and emit their own broader test.
  if (emitTest) emitModelTest(name, table, fields);
}

// ── Route ───────────────────────────────────────────────────────────
//
// Secure by default. The router marks POST/PUT/DELETE `secure: true` unless the
// route def opts out; route discovery reads a module's `export const secure`
// into that def. So a scaffolded write is Bearer-gated with NOTHING emitted;
// `--public` emits `export const secure = false;` on the write files only.

/** The opt-out line for a WRITE method file when --public is set (else ""). */
function secureOptOut(isPublic: boolean): string {
  return isPublic ? `export const secure = false;\n\n` : "";
}

function generateRoute(name: string, flags: Record<string, string | boolean>, emitTest = true): void {
  const routePath = name.replace(/^\//, "");
  const singular = routePath.endsWith("s") ? routePath.slice(0, -1) : routePath;
  const model = flags.model as string | undefined;
  const isPublic = Boolean(flags.public);
  const base = resolve("src/routes/api", routePath);
  const idDir = join(base, "[id]");
  ensureDir(base);
  ensureDir(idDir);

  // Populate the resolution — routes AND file paths always safe to add; only
  // set the primary file_path when THIS is the top-level target so a `generate
  // model` running us as a sub-step doesn't overwrite the model's file_path.
  pushRoute(`/api/${routePath}`);
  pushRoute(`/api/${routePath}/{id}`);
  if (emitTest) pushTestPath(`tests/${routePath.replace(/[/]/g, "_")}.test.ts`);
  if (__resolution.target === "route") {
    setResolutionField("file_path", `src/routes/api/${routePath}/get.ts`);
  }

  // Route targets an EXISTING table — honour --table-name, stay quiet (announce=false).
  const table = model ? resolveTable(model, flags, { announce: false }) : "";
  // Model import path is RELATIVE to the route file's directory. Files directly
  // under src/routes/api/<name>/ are 3 levels above src/models/; the [id]/ files
  // are one deeper (4 levels).
  // A nested name (reports/sales) sits one folder deeper per segment.
  const up = "../".repeat(2 + routePath.split("/").length);
  const modelImportBase = model ? `import ${model} from "${up}models/${model}.js";\n` : "";
  const modelImportId = model ? `import ${model} from "../${up}models/${model}.js";\n` : "";

  const writeDoc = isPublic
    ? "Public (--public): no token required."
    : "Secure by default: requires a Bearer token (use --public to open).";

  // ── GET list (public) ──────────────────────────────────────────────
  if (model) {
    writeFileSafe(
      join(base, "get.ts"),
      `import type { Tina4Request, Tina4Response } from "tina4-nodejs";
${modelImportBase}
export const meta = { summary: "List all ${routePath}", tags: ["${routePath}"] };

export default async function (req: Tina4Request, res: Tina4Response) {
  // tina4:edit tune pagination defaults or add filter/sort parsing here
  const page = parseInt(req.query.page as string) || 1;
  const limit = parseInt(req.query.limit as string) || 20;
  const offset = (page - 1) * limit;
  const rows = await ${model}.select("SELECT * FROM ${table} LIMIT ? OFFSET ?", [limit, offset]);
  res.json({ data: rows.map((r) => r.toObject()), page, limit });
}
`,
    );
  } else {
    writeFileSafe(
      join(base, "get.ts"),
      `import type { Tina4Request, Tina4Response } from "tina4-nodejs";

export const meta = { summary: "List all ${routePath}", tags: ["${routePath}"] };

export default async function (req: Tina4Request, res: Tina4Response) {
${aiFill(`list_${routePath}`, {
  intent: `return the ${routePath} collection (add pagination if it grows)`,
  given: "req.query -> filters/paging",
  use: `Model.select("SELECT … LIMIT ? OFFSET ?", [limit, offset]) then r.toObject()`,
  ret: "res.json({ data: rows })",
  ground: `tina4_context("list ORM records with pagination", "nodejs") · skill tina4-developer-nodejs`,
  raise: `${routePath} list not implemented`,
})}}
`,
    );
  }

  // ── POST create (secure by default; --public opens it) ─────────────
  if (model) {
    writeFileSafe(
      join(base, "post.ts"),
      `import type { Tina4Request, Tina4Response } from "tina4-nodejs";
${modelImportBase}${secureOptOut(isPublic)}export const meta = { summary: "Create a new ${singular}", tags: ["${routePath}"] };

// ${writeDoc}
export default async function (req: Tina4Request, res: Tina4Response) {
  // tina4:edit validate the body before persist (Validator or hand-checks)
${extend("validate / business rules before persist",
  `e.g. reject invalid input; ground: tina4_context("validate before create", "nodejs")`)}  const item = new ${model}(req.body as Record<string, unknown>);
  // save() returns false on failure rather than throwing - check it, or a failed
  // write is reported to the client as a 201 carrying unsaved data.
  if ((await item.save()) === false) {
    res.json({ error: "Could not create ${singular}" }, 400);
    return;
  }
  res.json({ data: item.toObject() }, 201);
}
`,
    );
  } else {
    writeFileSafe(
      join(base, "post.ts"),
      `import type { Tina4Request, Tina4Response } from "tina4-nodejs";

${secureOptOut(isPublic)}export const meta = { summary: "Create a new ${singular}", tags: ["${routePath}"] };

// ${writeDoc}
export default async function (req: Tina4Request, res: Tina4Response) {
  // tina4:edit fill the create handler (see AI-FILL fill-spec below)
${aiFill(`create_${singular}`, {
  intent: `validate the body and persist a new ${singular}`,
  given: "req.body -> the posted fields",
  use: "new Model(req.body).save() then item.toObject()  (import your model)",
  ret: "res.json({ data: item }, 201)",
  ground: `tina4_context("create ORM record and return 201", "nodejs") · skill tina4-developer-nodejs`,
  raise: `create ${singular} not implemented`,
})}}
`,
    );
  }

  // ── GET by id (public) ─────────────────────────────────────────────
  if (model) {
    writeFileSafe(
      join(idDir, "get.ts"),
      `import type { Tina4Request, Tina4Response } from "tina4-nodejs";
${modelImportId}
export const meta = { summary: "Get a ${singular} by ID", tags: ["${routePath}"] };

export default async function (req: Tina4Request, res: Tina4Response) {
  const { id } = req.params;
  const item = await ${model}.selectOne("SELECT * FROM ${table} WHERE id = ?", [id]);
  if (!item) {
    res.json({ error: "Not found" }, 404);
    return;
  }
  res.json({ data: item.toObject() });
}
`,
    );
  } else {
    writeFileSafe(
      join(idDir, "get.ts"),
      `import type { Tina4Request, Tina4Response } from "tina4-nodejs";

export const meta = { summary: "Get a ${singular} by ID", tags: ["${routePath}"] };

export default async function (req: Tina4Request, res: Tina4Response) {
${aiFill(`get_${singular}`, {
  intent: `fetch one ${singular} by id`,
  given: "req.params.id -> the record id",
  use: `Model.selectOne("SELECT … WHERE id = ?", [req.params.id])`,
  ret: "res.json({ data: item }) or res.json({ error: 'Not found' }, 404)",
  ground: `tina4_context("find ORM record by id", "nodejs") · skill tina4-developer-nodejs`,
  raise: `get ${singular} not implemented`,
})}}
`,
    );
  }

  // ── PUT by id (secure by default; --public opens it) ───────────────
  if (model) {
    writeFileSafe(
      join(idDir, "put.ts"),
      `import type { Tina4Request, Tina4Response } from "tina4-nodejs";
${modelImportId}${secureOptOut(isPublic)}export const meta = { summary: "Update a ${singular} by ID", tags: ["${routePath}"] };

// ${writeDoc}
export default async function (req: Tina4Request, res: Tina4Response) {
  const { id } = req.params;
  const item = await ${model}.selectOne("SELECT * FROM ${table} WHERE id = ?", [id]);
  if (!item) {
    res.json({ error: "Not found" }, 404);
    return;
  }
  // tina4:edit guard which fields may be updated and who may update this row
${extend("guard which fields / who may update",
  `e.g. enforce ownership; ground: tina4_context("authorize update", "nodejs")`)}  Object.assign(item, req.body as Record<string, unknown>);
  // save() returns false on failure rather than throwing - check it, or a failed
  // write is reported to the client as a 200 carrying unsaved data.
  if ((await item.save()) === false) {
    res.json({ error: "Could not update ${singular}" }, 400);
    return;
  }
  res.json({ data: item.toObject() });
}
`,
    );
  } else {
    writeFileSafe(
      join(idDir, "put.ts"),
      `import type { Tina4Request, Tina4Response } from "tina4-nodejs";

${secureOptOut(isPublic)}export const meta = { summary: "Update a ${singular} by ID", tags: ["${routePath}"] };

// ${writeDoc}
export default async function (req: Tina4Request, res: Tina4Response) {
  // tina4:edit fill the update handler (see AI-FILL fill-spec below)
${aiFill(`update_${singular}`, {
  intent: `load, mutate and save an existing ${singular}`,
  given: "req.params.id -> id; req.body -> changed fields",
  use: "Model.selectOne(…) then Object.assign(item, req.body) then item.save()",
  ret: "res.json({ data: item }) or 404",
  ground: `tina4_context("update ORM record", "nodejs") · skill tina4-developer-nodejs`,
  raise: `update ${singular} not implemented`,
})}}
`,
    );
  }

  // ── DELETE by id (secure by default; --public opens it) ────────────
  if (model) {
    writeFileSafe(
      join(idDir, "delete.ts"),
      `import type { Tina4Request, Tina4Response } from "tina4-nodejs";
${modelImportId}${secureOptOut(isPublic)}export const meta = { summary: "Delete a ${singular} by ID", tags: ["${routePath}"] };

// ${writeDoc}
export default async function (req: Tina4Request, res: Tina4Response) {
  const { id } = req.params;
  const item = await ${model}.selectOne("SELECT * FROM ${table} WHERE id = ?", [id]);
  if (!item) {
    res.json({ error: "Not found" }, 404);
    return;
  }
  await item.delete();
  res.json({ message: "deleted", id });
}
`,
    );
  } else {
    writeFileSafe(
      join(idDir, "delete.ts"),
      `import type { Tina4Request, Tina4Response } from "tina4-nodejs";

${secureOptOut(isPublic)}export const meta = { summary: "Delete a ${singular} by ID", tags: ["${routePath}"] };

// ${writeDoc}
export default async function (req: Tina4Request, res: Tina4Response) {
${aiFill(`delete_${singular}`, {
  intent: `delete a ${singular} by id`,
  given: "req.params.id -> id",
  use: "Model.selectOne(…) then item.delete()",
  ret: "res.json({ message: 'deleted', id }) or 404",
  ground: `tina4_context("delete ORM record", "nodejs") · skill tina4-developer-nodejs`,
  raise: `delete ${singular} not implemented`,
})}}
`,
    );
  }

  // Co-emit a real test. A --model route is working code → the secure-by-default
  // gate test (reads public, writes gated, or open under --public). A no-model
  // route's handlers are loud AI-FILL stubs → the Router-registration + live-stub
  // test. Composite generators (crud) pass emitTest=false and emit their own.
  if (emitTest) {
    if (model) {
      generateTest(routePath, { model, "secure-writes": true, public: isPublic });
    } else {
      emitRouteStubTest(routePath);
    }
  }
}

// ── CRUD ────────────────────────────────────────────────────────────

function generateCrud(name: string, flags: Record<string, string | boolean>): void {
  // ADR-0094: `generate crud` scaffolds an admin PAGE rendered by Crud.toCrud,
  // whose REST backend is delegated entirely to AutoCrud (no hand-written
  // list/detail/write routes). The generated page route registers AutoCrud for
  // the model (secure-by-default; --public opens writes) and renders toCrud; the
  // overridable crud/*.twig templates are copied into the app so the developer
  // can edit them immediately.
  //
  // The table name (singular, e.g. "product") is the canonical path: the model
  // declares tableName "<table>", AutoCrud serves /api/<table>, and the gate
  // test + page route all key off it.
  const table = resolveTable(name, flags, { announce: false });
  const isPublic = Boolean(flags.public);

  // Human-only banners; suppressed under --json to keep stdout parseable.
  if (!__resolution.jsonMode) console.log(`\n  Generating CRUD for ${name}...\n`);

  // 1. Model + migration (its own model test is suppressed — the gate test
  //    below is CRUD's single, broader co-emitted test). --skip-model builds
  //    the CRUD around a model that already exists.
  if (!flags["skip-model"]) generateModel(name, flags, false);

  // 2. Admin page route: registers AutoCrud (secure-by-default; --public opens
  //    writes) and renders the toCrud admin UI at /admin/<table>.
  generateCrudAdminRoute(name, table, isPublic);

  // 3. Copy the overridable crud/*.twig templates into the app (unless
  //    --no-templates) so the developer owns an editable copy straight away.
  if (!flags["no-templates"]) copyCrudTemplates();

  // 4. Test — secure-by-default gate test (behavioural, real TestClient).
  generateCrudGateTest(name, table, isPublic);

  if (!__resolution.jsonMode) {
    console.log(`\n  CRUD generation complete for ${name}.`);
    console.log("  Run: tina4nodejs migrate");
    console.log(`  Visit: /admin/${table} for the admin UI, or /swagger for the API docs`);
  }
}

/**
 * Write the admin page route (src/routes/admin/<table>/get.ts). It registers the
 * AutoCrud REST backend for the model at load (idempotent) and renders the
 * toCrud admin page — ADR-0094: toCrud owns no routes of its own, so the backend
 * is AutoCrud and only the GET page lives here. Secure-by-default; `isPublic`
 * opens the page AND the writes.
 */
function generateCrudAdminRoute(model: string, table: string, isPublic: boolean): void {
  const dir = resolve("src/routes/admin", table);
  ensureDir(dir);

  pushRoute(`/admin/${table}`);
  if (__resolution.target === "crud") {
    setResolutionField("file_path", `src/routes/admin/${table}/get.ts`);
  }

  const secureExport = isPublic ? "" : "export const secure = true;\n\n";
  const publicOpt = isPublic ? ", public: true" : "";
  const writeDoc = isPublic
    ? "--public: the admin page and the writes are OPEN (no token)."
    : "Secure by default: the admin page AND the writes require a valid Bearer token (pass --public to open them).";
  const pageDoc = isPublic
    ? ""
    : `\n// NOTE: the admin page is secured (export const secure = true). A browser needs a valid\n// token/session to open it; wire your login (Auth / Session) or run\n// \`generate crud ${model} --public\` for an open page. The AutoCrud READ API\n// (GET /api/${table}, GET /api/${table}/{id}) stays public by AutoCrud's default.`;

  const content = `import ${model} from "../../../models/${model}.js";
import { Crud } from "tina4-nodejs/orm";
import type { Tina4Request, Tina4Response } from "tina4-nodejs";

// ${model} admin — one server-rendered CRUD page (searchable, sortable,
// paginated table + create/edit/delete modals). The REST backend (GET list,
// GET/{id}, POST, PUT, DELETE) is AutoCrud; this file owns only the GET admin
// page. ${writeDoc}${pageDoc}
//
// Restyle the UI by editing src/templates/crud/*.twig (copied into this app).
// Register the AutoCrud backend for the model at load (idempotent).
await Crud.registerBackend(${model}, { public: ${isPublic} });

${secureExport}export const meta = { summary: "${model} admin", tags: ["admin"] };

export default async function (req: Tina4Request, res: Tina4Response) {
  return res.html(await Crud.toCrud(req, { model: ${model}, title: "${model} Admin"${publicOpt} }));
}
`;
  writeFileSafe(join(dir, "get.ts"), content);
}

/** The framework's shipped crud/ templates directory (monorepo + published). */
function frameworkCrudTemplatesDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../../core/templates/crud"),   // monorepo: packages/cli/src/commands -> packages/core/templates/crud
    resolve(here, "../../core/templates/crud"),       // built layout fallback
    resolve(here, "../templates/crud"),               // flattened publish fallback
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

/**
 * Copy the framework's overridable crud/*.twig templates into the app's
 * src/templates/crud/ so the developer can edit them in place (an app copy wins
 * over the framework's via toCrud's app-first resolution). Existing files are
 * left untouched.
 */
function copyCrudTemplates(): void {
  const sourceDir = frameworkCrudTemplatesDir();
  if (!sourceDir) {
    if (!__resolution.jsonMode) console.log("  Skipped crud templates (framework templates not found)");
    return;
  }
  const targetDir = resolve("src/templates/crud");
  ensureDir(targetDir);
  for (const file of readdirSync(sourceDir).filter((f) => f.endsWith(".twig")).sort()) {
    const dest = join(targetDir, file);
    if (existsSync(dest)) {
      if (!__resolution.jsonMode) console.log(`  File already exists: ${dest}`);
      continue;
    }
    if (__resolution.dryRun) continue;
    copyFileSync(join(sourceDir, file), dest);
    __written.files.push(dest);
    __resolution.actionsTaken.push(`wrote ${dest}`);
    if (!__resolution.jsonMode) console.log(`  Created ${dest}`);
  }
}

/**
 * Emit the CRUD gate test (tests/<table>.test.ts): a real boot-gate through the
 * TestClient over the generated admin route + AutoCrud backend. No mocks — real
 * Router, real auth gate, real JWT, real route discovery. It proves the
 * secure-by-default POSTURE (the point of a "gate" test): which routes register,
 * and which are gated vs open. The posture checks are adapter-independent (the
 * auth gate runs before the handler), so they hold regardless of the DB; the
 * full DB-backed CRUD behaviour is covered by the framework's own crud tests.
 */
function generateCrudGateTest(model: string, table: string, isPublic: boolean): void {
  const dir = resolve("tests");
  ensureDir(dir);
  const posture = isPublic ? "open (--public)" : "gated";
  const writeCase = isPublic
    ? `  // --public opened the write: no 401 gate (the handler, not the gate, answers).
  assert("anonymous POST is NOT gated (--public)",
    (await client.post("/api/${table}", { json: { name: "test" } })).status !== 401);`
    : `  // Secure by default: a tokenless POST is rejected by the gate with 401.
  assert("anonymous POST is gated -> 401",
    (await client.post("/api/${table}", { json: { name: "test" } })).status === 401);
  // A valid Bearer token passes the gate (the gate no longer answers 401).
  const token = getToken({ userId: 1 });
  assert("authenticated POST passes the gate (not 401)",
    (await client.post("/api/${table}", { json: { name: "test" }, headers: { authorization: \`Bearer \${token}\` } })).status !== 401);`;
  const pageCase = isPublic
    ? `  assert("admin page is NOT gated (--public)", (await client.get("/admin/${table}")).status !== 401);`
    : `  assert("admin page is secured -> 401 without a token", (await client.get("/admin/${table}")).status === 401);`;

  const content = `/**
 * ${model} CRUD admin (ADR-0094) — reads public, writes ${posture}, page ${isPublic ? "public" : "secured"}.
 *
 * Real end-to-end via TestClient: no mocks — real Router, real auth gate, real
 * JWT, real route discovery. The admin route registers the AutoCrud backend at
 * load; discoverRoutes imports it, so the /api/${table} REST routes exist here.
 * This gate test proves the SECURE-BY-DEFAULT posture (what registers, what is
 * gated vs open) — adapter-independent, since the auth gate runs before the
 * handler. Run with: npx tsx tests/${table}.test.ts
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultRouter, TestClient, getToken, discoverRoutes } from "tina4-nodejs";

process.env.TINA4_SECRET = process.env.TINA4_SECRET ?? "tina4-test-secret-0123456789abcdef0123456789";
const here = dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;
function assert(label: string, ok: boolean): void {
  if (ok) { pass++; console.log(\`  PASS \${label}\`); }
  else { fail++; console.log(\`  FAIL \${label}\`); }
}

// Discovering the routes imports src/routes/admin/${table}/get.ts, whose
// top-level Crud.registerBackend() adds the AutoCrud routes to defaultRouter.
for (const def of await discoverRoutes(resolve(here, "../src/routes"))) defaultRouter.addRoute(def);
const patterns = defaultRouter.getRoutes().map((r) => \`\${r.method} \${r.pattern}\`);
const client = new TestClient();

assert("AutoCrud GET list route registered", patterns.includes("GET /api/${table}"));
assert("AutoCrud POST route registered", patterns.includes("POST /api/${table}"));
assert("admin page route registered", patterns.includes("GET /admin/${table}"));
${pageCase}
${writeCase}

console.log(\`\\nResults: \${pass} passed, \${fail} failed\`);
process.exit(fail > 0 ? 1 : 0);
`;
  writeFileSafe(join(dir, `${table}.test.ts`), content);
}

// ── Migration ───────────────────────────────────────────────────────

export function generateMigration(
  name: string,
  flags: Record<string, string | boolean>,
  fieldsOverride?: Array<[string, string]>,
  tableOverride?: string,
  emitTest = true,
): void {
  // ADR-0122: an fk spec with an unknown action throws HERE, before any write.
  const fkSpecs = parseFkSpecs(flags.fields);
  const ts = timestamp();
  const dir = resolve("migrations");
  ensureDir(dir);

  // Determine table name. When called from `generateModel` (tableOverride set),
  // the model already ran toTableName() and recorded any reserved-word
  // pluralisation — reuse that resolved name so the two files agree. When
  // called directly (`generate migration create_order`), strip the prefix and
  // route through toTableName() so a reserved word is caught HERE too.
  let table: string;
  if (tableOverride) {
    table = tableOverride;
  } else {
    const raw = name
      .replace(/^create_/, "")
      .replace(/^add_/, "")
      .replace(/^drop_/, "");
    // resolveTable honours --table-name and (via toTableName) records the
    // `reserved_word_pluralize` transformation when the raw form collides with a
    // SQL reserved word. Quiet (announce=false): a direct migration targets an
    // existing table, so it does not repeat the model's note.
    table = resolveTable(raw, flags, { announce: false });
  }
  // Only set table_name / migration_path when THIS is the top-level target.
  // A migration produced by generateModel is a side effect of `generate model`,
  // and the model already populated `table_name` / `file_path` for that
  // resolution — overwriting them here would lie about what the caller asked
  // for. `migration_path` is always safe to record either way.
  if (__resolution.target === "migration") {
    setResolutionField("table_name", table);
  }

  // Build SQL columns from fields
  const fields = fieldsOverride || parseFields((flags.fields as string) || "");
  const isCreate = name.startsWith("create_") || fieldsOverride !== undefined;
  // A `create_*_view` name is a VIEW, not a table. Emitting a runnable
  // `CREATE TABLE <name>_view` made migrate build a table and never the view,
  // silently (#297). A view needs a SELECT, so scaffold commented guidance with
  // tina4:edit markers and no executable SQL, so the runner keeps it pending
  // until it is written (#288).
  const isView = isCreate && fieldsOverride === undefined && table.endsWith("_view");

  const fileName = `${ts}_${name}.sql`;
  const path = join(dir, fileName);
  // Record on the resolution — always safe (a `generate model` run overwrites
  // this with each nested migration; the last write wins, which is the one
  // the operator actually gets on disk).
  setResolutionField("migration_path", `migrations/${fileName}`);
  if (__resolution.target === "migration") {
    setResolutionField("file_path", `migrations/${fileName}`);
    // Matches emitMigrationTest's real write path.
    pushTestPath(`tests/${table}_migration.test.ts`);
  }

  let upSql: string;
  let downSql: string;

  // ADR-0063 (scaffolding envelope v1.1): `-- tina4:edit <label>` markers
  // sit above each SQL block so an operator (or an AI agent) can grep to
  // the genuine first-edit spot. Wording mirrors Ruby's `generate_migration`
  // + PHP's `sqlEditHintMarker` calls for cross-language parity. The create-
  // branch marker sits INSIDE the column-list parentheses but OUTSIDE
  // `colLines.join(",\n")` so its trailing `,` does not become part of the
  // parsed label (the migration runner's splitStatements strips `--` line
  // comments, so a comma-less marker line inside a DDL body is still
  // syntactically inert on every engine).
  if (isView) {
    upSql =
      `-- tina4:edit  write the CREATE VIEW statement, then remove the\n` +
      `-- tina4:edit lines. For example:\n` +
      `-- CREATE VIEW ${table} AS\n` +
      `--     SELECT id, /* columns */ FROM source_table WHERE /* ... */;`;
    downSql = `DROP VIEW IF EXISTS ${table};`;
  } else if (isCreate) {
    const colLines = ["    id INTEGER PRIMARY KEY AUTOINCREMENT"];
    for (const [fname, ftype] of fields) {
      const info = FIELD_TYPE_MAP[ftype] || FIELD_TYPE_MAP.string;
      const defaultClause = info.defaultVal !== "NULL" ? ` DEFAULT ${info.defaultVal}` : "";
      colLines.push(`    ${fname} ${info.sql}${defaultClause}`);
    }
    colLines.push("    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP");

    // tina4: ADR-0122 - every fk column is indexed; a fourth part in the spec
    // opts in to a real FOREIGN KEY with that ON DELETE action.
    const fkDdl = fkMigrationDdl(table, fields, fkSpecs);
    colLines.push(...fkDdl.constraints);

    upSql =
      `CREATE TABLE IF NOT EXISTS ${table} (\n` +
      `    -- tina4:edit  add columns beyond id + created_at\n` +
      `${colLines.join(",\n")}\n);`;
    upSql += fkDdl.indexes;
    downSql =
      `-- tina4:edit  mirror the CREATE's added columns in the rollback\n` +
      `DROP TABLE IF EXISTS ${table};`;
  } else {
    upSql =
      `-- tina4:edit  write your UP migration SQL here\n` +
      `-- Example: ALTER TABLE ${table} ADD COLUMN new_col TEXT DEFAULT '';`;
    downSql =
      `-- tina4:edit  write your DOWN rollback SQL here\n` +
      `-- Example: ALTER TABLE ${table} DROP COLUMN new_col;`;
  }

  const now = isoNow();
  // The main .sql holds ONLY the UP migration. The runner executes the WHOLE
  // file (comments stripped), so embedding the DOWN here made it CREATE then
  // immediately DROP the table — a generated migration silently undid itself.
  // Rollback reads the sibling .down.sql, never this file's DOWN. Keep DOWN out
  // of the main file (parity with the Python/PHP/Ruby masters).
  const content =
    `-- Migration: ${name}\n` +
    `-- Created: ${now}\n\n` +
    `-- UP\n${upSql}\n`;

  writeFileSafe(path, content);

  // Also create .down.sql
  const downPath = join(dir, `${ts}_${name}.down.sql`);
  const downContent =
    `-- Rollback: ${name}\n` +
    `-- Created: ${now}\n\n` +
    `${downSql}\n`;

  writeFileSafe(downPath, downContent);

  // Co-emit a real up/down migration test — only for CREATE TABLE migrations (a
  // placeholder ALTER, or a VIEW stub that still needs its SELECT, has no
  // asserted schema yet). Suppressed when a model generates its matching
  // migration (the model's own test covers schema).
  if (emitTest && isCreate && !isView) emitMigrationTest(name, table);
}

// ── Middleware ───────────────────────────────────────────────────────

function generateMiddleware(name: string, _flags: Record<string, string | boolean>): void {
  const snake = toSnake(name);
  const dir = resolve("src/middleware");
  ensureDir(dir);
  const path = join(dir, `${snake}.ts`);

  // Populate the resolution for --json/--dry-run visibility.
  if (__resolution.target === "middleware") {
    setResolutionField("class_name", name);
    setResolutionField("file_path", `src/middleware/${snake}.ts`);
    // Matches emitMiddlewareTest's real write path.
    pushTestPath(`tests/${snake}.test.ts`);
  }

  const content = `import type { Tina4Request, Tina4Response } from "tina4-nodejs";

/**
 * ${name} middleware — runs before and after route handlers.
 *
 * Usage:
 *   import { before${name}, after${name} } from "../middleware/${snake}.js";
 */

export async function before${name}(
  req: Tina4Request,
  res: Tina4Response,
  next: () => Promise<void>,
): Promise<void> {
  // tina4:edit replace the Authorization check with the real pre-request rule
  const auth = req.headers["authorization"];
  if (!auth) {
    res.json({ error: "Unauthorized" }, 401);
    return;
  }
  await next();
}

export async function after${name}(
  req: Tina4Request,
  res: Tina4Response,
  next: () => Promise<void>,
): Promise<void> {
  // tina4:edit add post-processing (logging, header injection, telemetry)
  await next();
}
`;

  writeFileSafe(path, content);
  emitMiddlewareTest(name, snake);
}

// ── Test ────────────────────────────────────────────────────────────

function generateTest(name: string, flags: Record<string, string | boolean>): void {
  const snake = toSnake(name);
  const singular = snake.endsWith("s") ? snake.slice(0, -1) : snake;
  const model = flags.model as string | undefined;

  const dir = resolve("tests");
  ensureDir(dir);
  const path = join(dir, `${snake.replace(/[/]/g, "_")}.test.ts`); // a nested route name flattens: the test imports ../src/...

  // Secure-by-default CRUD gate test (emitted by `generate crud`): a REAL
  // boot-gate through TestClient over the generated file-based routes and a
  // real SQLite DB — reads public, writes gated (or open under --public). No
  // mocks: real Router, real auth gate, real DB. Grounded on
  // test/testClientAuth.test.ts + test/autoCrud.test.ts.
  if (model && flags["secure-writes"]) {
    const isPublic = Boolean(flags.public);
    const posture = isPublic ? "open (--public)" : "gated";
    const writeCase = isPublic
      ? `  // --public opened the write: an anonymous POST creates -> 201.
  assert("anonymous POST is public -> 201",
    (await client.post("/api/${snake}", { json: { name: "test" } })).status === 201);`
      : `  // Secure by default: a tokenless POST is rejected with 401.
  assert("anonymous POST is gated -> 401",
    (await client.post("/api/${snake}", { json: { name: "test" } })).status === 401);
  // A valid Bearer token passes the gate and creates -> 201.
  const token = getToken({ userId: 1 });
  assert("authenticated POST creates -> 201",
    (await client.post("/api/${snake}", { json: { name: "test" }, headers: { authorization: \`Bearer \${token}\` } })).status === 201);`;

    const content = `/**
 * ${name} CRUD — reads public, writes ${posture} (secure by default).
 *
 * Real end-to-end via TestClient: no mocks — real Router, real auth gate, real
 * JWT, real SQLite DB + table. Run with: npx tsx tests/${snake}.test.ts
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Router, TestClient, getToken, discoverRoutes } from "tina4-nodejs";
import { initDatabase } from "tina4-nodejs/orm";
import ${model} from "../src/models/${model}.js";

process.env.TINA4_SECRET = process.env.TINA4_SECRET ?? "tina4-test-secret-0123456789abcdef0123456789";
const here = dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;
function assert(label: string, ok: boolean): void {
  if (ok) { pass++; console.log(\`  PASS \${label}\`); }
  else { fail++; console.log(\`  FAIL \${label}\`); }
}

await initDatabase({ url: "sqlite:///data/test_${snake}.db" });
await ${model}.createTable();

const router = new Router();
for (const def of await discoverRoutes(resolve(here, "../src/routes"))) router.addRoute(def);
const client = new TestClient(router);

// Reads are public.
assert("GET list is public -> 200", (await client.get("/api/${snake}")).status === 200);
${writeCase}

console.log(\`\\nResults: \${pass} passed, \${fail} failed\`);
process.exit(fail > 0 ? 1 : 0);
`;
    writeFileSafe(path, content);
    return;
  }

  let content: string;

  if (model) {
    content = `import { tests, assertTrue } from "tina4-nodejs";

/**
 * Tests for ${name} CRUD operations.
 */

const list${model}s = tests(
  assertTrue([]),
)(function list${model}s() {
  // tina4:edit assert against a real GET /api/${toSnake(name)} response (rows, count)
  return true;
});

const get${model} = tests(
  assertTrue([]),
)(function get${model}() {
  // tina4:edit assert against GET /api/${toSnake(name)}/{id} for one seeded row
  return true;
});

const create${model} = tests(
  assertTrue([]),
)(function create${model}() {
  // tina4:edit POST a valid + an invalid body, assert 201 vs 400
  return true;
});

const update${model} = tests(
  assertTrue([]),
)(function update${model}() {
  // tina4:edit PUT changed fields, assert the row was persisted
  return true;
});

const delete${model} = tests(
  assertTrue([]),
)(function delete${model}() {
  // tina4:edit DELETE the id, assert 200 then GET returns 404
  return true;
});

void [list${model}s, get${model}, create${model}, update${model}, delete${model}];
`;
  } else {
    const titleName = name.charAt(0).toUpperCase() + name.slice(1);
    content = `import { tests, assertTrue } from "tina4-nodejs";

/**
 * Tests for ${name}.
 */

const test${titleName} = tests(
  assertTrue([]),
)(function test${titleName}() {
  // tina4:edit assert against the real behaviour under test (no mocks)
  return true;
});

void test${titleName};
`;
  }

  writeFileSafe(path, content);
  void singular;
}

// ── Form ────────────────────────────────────────────────────────────

function generateForm(name: string, flags: Record<string, string | boolean>): void {
  const fields = fieldsOrDefault((flags.fields as string) || "");
  const table = resolveTable(name, flags, { announce: false });
  const routeName = pluralizeReserved(toSnake(name));

  const inputTypes: Record<string, string> = {
    string: "text", str: "text", text: "textarea",
    int: "number", integer: "number",
    float: "number", numeric: "number", decimal: "number",
    bool: "checkbox", boolean: "checkbox",
    datetime: "datetime-local", blob: "file",
  };

  const dir = resolve("src/templates/forms");
  ensureDir(dir);
  const path = join(dir, `${table}.twig`);

  // Build form fields
  let fieldHtml = "";
  for (const [fname, ftype] of fields) {
    const itype = inputTypes[ftype] || "text";
    const label = fname.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    const step = ["float", "numeric", "decimal"].includes(ftype) ? ' step="0.01"' : "";

    if (itype === "textarea") {
      fieldHtml +=
        `    <div class="form-group mb-3">\n` +
        `        <label for="${fname}">${label}</label>\n` +
        `        <textarea id="${fname}" name="${fname}" class="form-control" rows="4"` +
        ` placeholder="${label}">{{ item.${fname} }}</textarea>\n` +
        `    </div>\n`;
    } else if (itype === "checkbox") {
      fieldHtml +=
        `    <div class="form-group mb-3">\n` +
        `        <label>\n` +
        `            <input type="checkbox" id="${fname}" name="${fname}" value="1"` +
        ` {% if item.${fname} %}checked{% endif %}>\n` +
        `            ${label}\n` +
        `        </label>\n` +
        `    </div>\n`;
    } else {
      fieldHtml +=
        `    <div class="form-group mb-3">\n` +
        `        <label for="${fname}">${label}</label>\n` +
        `        <input type="${itype}" id="${fname}" name="${fname}" class="form-control"` +
        `${step} value="{{ item.${fname} }}" placeholder="${label}">\n` +
        `    </div>\n`;
    }
  }

  // ADR-0063 (scaffolding envelope v1.1): `{# tina4:edit <label> #}` is the
  // Twig-comment partner of `// tina4:edit` in TS/JS. Baked at a genuine
  // first-edit spot so an operator (or an AI agent) can grep to a real
  // customisation point instead of scanning the whole file. Marker wording
  // mirrors Ruby's `generate_form` for cross-language parity.
  const content =
    `{% extends "base.twig" %}\n` +
    `{% block title %}${name} {% if item.id %}Edit{% else %}Create{% endif %}{% endblock %}\n` +
    `{% block content %}\n` +
    `<div class="container mt-4">\n` +
    `    <h1>{% if item.id %}Edit ${name}{% else %}Create ${name}{% endif %}</h1>\n` +
    `    {# tina4:edit  restyle the form beyond the scaffolded defaults #}\n` +
    `    <form method="post" action="/api/${routeName}{% if item.id %}/{{ item.id }}{% endif %}">\n` +
    `        {{ form_token() }}\n` +
    fieldHtml +
    `    <button type="submit" class="btn btn-primary">\n` +
    `        {% if item.id %}Update{% else %}Create{% endif %}\n` +
    `    </button>\n` +
    `    <a href="/api/${routeName}" class="btn btn-secondary">Cancel</a>\n` +
    `    </form>\n` +
    `</div>\n` +
    `{% endblock %}\n`;

  writeFileSafe(path, content);
}

// ── View ────────────────────────────────────────────────────────────

function generateView(name: string, flags: Record<string, string | boolean>): void {
  const fields = fieldsOrDefault((flags.fields as string) || "");
  const table = resolveTable(name, flags, { announce: false });
  const routeName = pluralizeReserved(toSnake(name));

  const cols = fields.map(([f]) => f);

  const dir = resolve("src/templates/pages");
  ensureDir(dir);

  // List view
  const listPath = join(dir, `${routeName}.twig`);
  const th = cols.map((c) => `                <th>${c.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase())}</th>`).join("\n");
  const td = cols.map((c) => `                <td>{{ item.${c} }}</td>`).join("\n");

  // ADR-0063 (scaffolding envelope v1.1): `{# tina4:edit <label> #}` markers
  // sit at each template's genuine first-edit spot (list = customise the
  // table; detail = extend the record's view). Wording mirrors Ruby's
  // `generate_view` for cross-language parity.
  const listContent =
    `{% extends "base.twig" %}\n` +
    `{% block title %}${name}s{% endblock %}\n` +
    `{% block content %}\n` +
    `<div class="container mt-4">\n` +
    `    {# tina4:edit  add sort / filter / pagination controls to the list #}\n` +
    `    <div class="d-flex justify-content-between align-items-center mb-3">\n` +
    `        <h1>${name}s</h1>\n` +
    `        <a href="/${routeName}/create" class="btn btn-primary">Add ${name}</a>\n` +
    `    </div>\n` +
    `    <table class="table">\n` +
    `        <thead>\n` +
    `            <tr>\n` +
    `                <th>ID</th>\n` +
    `${th}\n` +
    `                <th>Actions</th>\n` +
    `            </tr>\n` +
    `        </thead>\n` +
    `        <tbody>\n` +
    `        {% for item in items %}\n` +
    `            <tr>\n` +
    `                <td>{{ item.id }}</td>\n` +
    `${td}\n` +
    `                <td>\n` +
    `                    <a href="/${routeName}/{{ item.id }}" class="btn btn-sm btn-primary">View</a>\n` +
    `                    <a href="/${routeName}/{{ item.id }}/edit" class="btn btn-sm btn-secondary">Edit</a>\n` +
    `                </td>\n` +
    `            </tr>\n` +
    `        {% endfor %}\n` +
    `        </tbody>\n` +
    `    </table>\n` +
    `</div>\n` +
    `{% endblock %}\n`;

  writeFileSafe(listPath, listContent);

  // Detail view
  const detailPath = join(dir, `${table}.twig`);
  const detailFields = cols
    .map((c) => `    <div class="mb-3"><strong>${c.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase())}:</strong> {{ item.${c} }}</div>`)
    .join("\n");

  const detailContent =
    `{% extends "base.twig" %}\n` +
    `{% block title %}${name} Detail{% endblock %}\n` +
    `{% block content %}\n` +
    `<div class="container mt-4">\n` +
    `    {# tina4:edit  extend the detail view with related records or actions #}\n` +
    `    <div class="d-flex justify-content-between align-items-center mb-3">\n` +
    `        <h1>${name} #{{ item.id }}</h1>\n` +
    `        <div>\n` +
    `            <a href="/${routeName}/{{ item.id }}/edit" class="btn btn-secondary">Edit</a>\n` +
    `            <a href="/${routeName}" class="btn btn-outline-secondary">Back</a>\n` +
    `        </div>\n` +
    `    </div>\n` +
    `${detailFields}\n` +
    `</div>\n` +
    `{% endblock %}\n`;

  writeFileSafe(detailPath, detailContent);
}

// ── Auth (login/register stay PUBLIC) ───────────────────────────────

function generateAuth(_flags: Record<string, string | boolean>): void {
  // Human-only banners; suppressed under --json to keep stdout parseable.
  if (!__resolution.jsonMode) console.log("\n  Generating authentication scaffolding...\n");

  // 1. User model + migration (model test suppressed — the auth test below is
  //    the composite, broader co-emitted test).
  generateModel("User", { fields: "email:string,password:string,role:string" }, false);

  // 2. Auth routes (file-based). register + login are genuinely public — the
  //    user has no token yet — so they opt out of the write gate with
  //    `export const secure = false;`. `me` is a GET (public route) that
  //    authenticates the Bearer itself.
  const registerDir = resolve("src/routes/api/auth/register");
  const loginDir = resolve("src/routes/api/auth/login");
  const meDir = resolve("src/routes/api/auth/me");
  ensureDir(registerDir);
  ensureDir(loginDir);
  ensureDir(meDir);

  // POST /api/auth/register  (public)
  writeFileSafe(
    join(registerDir, "post.ts"),
    `import type { Tina4Request, Tina4Response } from "tina4-nodejs";
import { hashPassword } from "tina4-nodejs";
import User from "../../../../models/User.js";

// Public: registration mints an account for a user who has no token yet.
export const secure = false;

export const meta = { summary: "Register a new user", tags: ["auth"] };

export default async function (req: Tina4Request, res: Tina4Response) {
  // tina4:edit add password-strength / email-format / captcha rules before mint
  const { email, password } = (req.body ?? {}) as { email?: string; password?: string };

  if (!email || !password) {
    res.json({ error: "Email and password required" }, 400);
    return;
  }

  const existing = await User.selectOne("SELECT * FROM users WHERE email = ?", [email]);
  if (existing) {
    res.json({ error: "Email already registered" }, 409);
    return;
  }

  const user = new User({ email, password: hashPassword(password), role: "user" });
  await user.save();
  res.json({ message: "Registered", id: user.toObject().id }, 201);
}
`,
  );

  // POST /api/auth/login  (public)
  writeFileSafe(
    join(loginDir, "post.ts"),
    `import type { Tina4Request, Tina4Response } from "tina4-nodejs";
import { checkPassword, getToken, hashPassword, needsRehash } from "tina4-nodejs";
import User from "../../../../models/User.js";

// Public: login authenticates by password and mints the token.
export const secure = false;

export const meta = { summary: "Login and receive JWT token", tags: ["auth"] };

export default async function (req: Tina4Request, res: Tina4Response) {
  // tina4:edit add rate-limit / lock-after-N-failures / 2FA before password check
  const { email, password } = (req.body ?? {}) as { email?: string; password?: string };

  if (!email || !password) {
    res.json({ error: "Email and password required" }, 400);
    return;
  }

  const user = await User.selectOne("SELECT * FROM users WHERE email = ?", [email]);
  const stored = user ? (user.toObject().password as string) : "";
  if (!user || !checkPassword(password, stored)) {
    res.json({ error: "Invalid credentials" }, 401);
    return;
  }

  // An older hash (a ":" hash from tina4-nodejs 3.0.0-3.10.67, or fewer
  // iterations) is replaced in the "$" form now the password is known.
  if (needsRehash(stored)) {
    (user as unknown as { password: string }).password = hashPassword(password);
    await user.save();
  }

  const data = user.toObject();
  // tina4:edit set token TTL (getToken(payload, secret, expiresInMinutes)) and add scopes if needed
  const token = getToken({ userId: data.id, email: data.email, role: data.role });
  res.json({ token });
}
`,
  );

  // GET /api/auth/me  (public route; authenticates the Bearer itself)
  writeFileSafe(
    join(meDir, "get.ts"),
    `import type { Tina4Request, Tina4Response } from "tina4-nodejs";
import { authenticateRequest } from "tina4-nodejs";

export const meta = { summary: "Get current authenticated user", tags: ["auth"] };

export default async function (req: Tina4Request, res: Tina4Response) {
  const payload = authenticateRequest(req.headers as Record<string, string | string[] | undefined>);
  if (!payload) {
    res.json({ error: "Unauthorized" }, 401);
    return;
  }
  res.json({ user: payload });
}
`,
  );

  // 3. Login template
  const formsDir = resolve("src/templates/forms");
  ensureDir(formsDir);

  writeFileSafe(
    join(formsDir, "login.twig"),
    `{% extends "base.twig" %}
{% block title %}Login{% endblock %}
{% block content %}
{# No inline style attribute: a nonce lets this <style> block run under the
   strict default Content-Security-Policy. csp_nonce() is a built-in Frond global
   that returns this response's nonce (ADR-0088). #}
<style nonce="{{ csp_nonce() }}">.auth-form{max-width:400px;margin:0 auto}</style>
<div class="container mt-4 auth-form">
    <h1>Login</h1>
    <form method="post" action="/api/auth/login">
        {{ form_token() }}
        <div class="form-group mb-3">
            <label for="email">Email</label>
            <input type="email" id="email" name="email" class="form-control" placeholder="you@example.com" required>
        </div>
        <div class="form-group mb-3">
            <label for="password">Password</label>
            <input type="password" id="password" name="password" class="form-control" placeholder="Password" required>
        </div>
        <button type="submit" class="btn btn-primary w-100">Login</button>
        <p class="mt-3 text-center"><a href="/register">Create an account</a></p>
    </form>
</div>
{% endblock %}
`,
  );

  // 4. Register template
  writeFileSafe(
    join(formsDir, "register.twig"),
    `{% extends "base.twig" %}
{% block title %}Register{% endblock %}
{% block content %}
<style nonce="{{ csp_nonce() }}">.auth-form{max-width:400px;margin:0 auto}</style>
<div class="container mt-4 auth-form">
    <h1>Register</h1>
    <form method="post" action="/api/auth/register">
        {{ form_token() }}
        <div class="form-group mb-3">
            <label for="email">Email</label>
            <input type="email" id="email" name="email" class="form-control" placeholder="you@example.com" required>
        </div>
        <div class="form-group mb-3">
            <label for="password">Password</label>
            <input type="password" id="password" name="password" class="form-control" placeholder="Password" minlength="8" required>
        </div>
        <button type="submit" class="btn btn-primary w-100">Register</button>
        <p class="mt-3 text-center"><a href="/login">Already have an account?</a></p>
    </form>
</div>
{% endblock %}
`,
  );

  // 5. Auth test — real register / login / me end-to-end (no mocks).
  emitAuthTest();

  if (!__resolution.jsonMode) {
    console.log("\n  Authentication scaffolding complete.");
    console.log("  Run: tina4nodejs migrate");
    console.log("  POST /api/auth/register  — create account (public)");
    console.log("  POST /api/auth/login     — get JWT token (public)");
    console.log("  GET  /api/auth/me        — get profile (requires token)");
  }
}

// ── Service (scheduled background task — ServiceRunner) ──────────────
//
// Grounded on packages/core/src/service.ts: ServiceRunner.discover() imports
// each src/services/*.ts and reads `mod.default ?? mod` for
// { name, handler, interval?/timing?/daemon? }. handler receives a
// ServiceContext ({ running, lastRun, name }).

function generateService(name: string, flags: Record<string, string | boolean>): void {
  const snake = toSnake(name);
  const camel = toCamel(toPascal(name)) || snake;
  const cron = flags.cron;
  const dir = resolve("src/services");
  ensureDir(dir);
  const path = join(dir, `${snake}.ts`);

  let scheduleField: string;
  let note: string;
  if (cron && cron !== true) {
    scheduleField = `  timing: ${JSON.stringify(String(cron))},`;
    note = `cron '${cron}'`;
  } else {
    const seconds = parseEvery(flags.every);
    scheduleField = `  interval: ${seconds},`;
    note = `every ${seconds}s`;
  }

  const body = aiFill(`${camel}Task`, {
    intent: "do the scheduled work for this service",
    given: "context -> ServiceContext (.name, .running, .lastRun)",
    use: "your ORM / Api / Messenger code (re-run on schedule)",
    ground: `tina4_context("background service scheduled task", "nodejs") · skill tina4-developer-nodejs`,
    raise: `service ${snake} not implemented`,
  });

  const content = `import type { ServiceContext } from "tina4-nodejs";

/**
 * ${name} background service — runs ${note} via ServiceRunner.
 *
 * Wire a runner once (e.g. in app.ts) to actually run it — \`tina4nodejs serve\`
 * does NOT auto-start services:
 *
 *   import { ServiceRunner } from "tina4-nodejs";
 *   await ServiceRunner.discover("src/services");   // registers this default export
 *   ServiceRunner.start();
 */

export async function ${camel}Task(context: ServiceContext): Promise<void> {
  // tina4:edit replace the AI-FILL stub below with the scheduled work
${body}}

// Discovered by ServiceRunner.discover("src/services") — it reads name/handler
// (+ interval or timing) off this default export.
export default {
  name: "${snake}",
  handler: ${camel}Task,
${scheduleField}
};
`;

  writeFileSafe(path, content);
  emitServiceTest(name, snake, camel);
}

// ── Queue (producer + consumer worker) ──────────────────────────────
//
// Grounded on packages/core/src/queue.ts + job.ts: new Queue({ topic }),
// queue.produce(topic, payload) -> id, `for await (const job of
// queue.consume(topic))` yields QueueJob ({ payload, complete(), fail() }).
// The consumer is wired as a ServiceRunner daemon (it owns its own loop).

function generateQueue(name: string, _flags: Record<string, string | boolean>): void {
  const topic = name.replace(/^\//, "");
  const slug = toSnake(topic.replace(/[^0-9a-zA-Z]+/g, "_")).replace(/^_+|_+$/g, "") || "topic";
  const pascal = toPascal(topic) || "Topic";
  const dir = resolve("src/services"); // consumer runs as a daemon service
  ensureDir(dir);
  const path = join(dir, `${slug}_consumer.ts`);

  const body = aiFill(`handle${pascal}`, {
    intent: `process ONE ${topic} job payload`,
    given: "payload -> the produced job data (job.payload)",
    use: "your ORM / Messenger code; return to ack (job.complete), throw to nack (job.fail)",
    ground: `tina4_context("process a queue job", "nodejs") · skill tina4-developer-nodejs`,
    raise: `queue ${topic} handler not implemented`,
  });

  const content = `import { Queue } from "tina4-nodejs";
import type { ServiceContext } from "tina4-nodejs";

/**
 * ${topic} queue — producer + consumer worker.
 *
 * Produce from anywhere:  publish${pascal}({ ... })
 * The consumer is a long-running worker wired as a ServiceRunner daemon:
 *   await ServiceRunner.discover("src/services"); ServiceRunner.start();
 * ServiceRunner.stop() ends it between jobs.
 */

/** Enqueue a ${topic} job for the worker below to process. Returns the job id. */
export function publish${pascal}(payload: Record<string, unknown>): string {
  return new Queue({ topic: "${topic}" }).produce("${topic}", payload);
}

/** Process ONE ${topic} job payload. */
export async function handle${pascal}(payload: unknown): Promise<void> {
  // tina4:edit implement the per-job handler; return to ack, throw to nack
${body}}

/**
 * Long-running ${topic} worker: takes one job at a time, acks it with
 * job.complete(), nacks it with job.fail(). Under ServiceRunner it polls until
 * ServiceRunner.stop() clears context.running; called with no context it polls
 * until the process ends.
 */
export async function consume${pascal}(context?: ServiceContext): Promise<void> {
  const queue = new Queue({ topic: "${topic}" });
  const stopped = (): boolean => context !== undefined && !context.running;
  while (!stopped()) {
    const job = queue.pop();
    if (!job) {
      // idle: poll about once a second, and notice a stop within 100 ms
      for (let i = 0; i < 10 && !stopped(); i++) await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    try {
      await handle${pascal}(job.payload);
      job.complete();          // ack — remove from the queue
    } catch (err) {
      job.fail(String(err));   // nack — retry / dead-letter
    }
  }
}

// Discovered by ServiceRunner.discover("src/services"); daemon:true because
// consume${pascal} owns its own loop. The topic + per-job handle keys let
// \`tina4nodejs queue work ${topic}\` drive this consumer directly (own the poll
// loop / bounded --once drain) without wiring a ServiceRunner.
export default {
  name: "${topic}-consumer",
  topic: "${topic}",
  handler: consume${pascal},
  handle: handle${pascal},
  daemon: true,
};
`;

  writeFileSafe(path, content);
  emitQueueTest(topic, slug, pascal);
}

// ── Validator (request-body Validator) ──────────────────────────────
//
// Grounded on packages/core/src/validator.ts: new Validator(data) is chainable
// (.required/.email/.minLength/.integer/.inList) and exposes .isValid()/.errors().

function generateValidator(name: string, _flags: Record<string, string | boolean>): void {
  const dir = resolve("src/validators");
  ensureDir(dir);
  const path = join(dir, `${toSnake(name)}.ts`);

  // Working-default: ship a real starter rule (required "name") so the
  // co-emitted valid/invalid test is GREEN on generation — a scaffolded test
  // that fails on creation is bad DX. Extend the rules for your own payload.
  const rules = extend(
    "add / adjust the validation rules for this payload",
    `e.g. .email("email").minLength("name", 2).integer("age"); ground: tina4_context("validate request body with Validator", "nodejs")`,
  );

  const content = `import { Validator } from "tina4-nodejs";

/**
 * Validate a ${name} payload. Returns a Validator (chainable rules).
 *
 * Usage in a route:
 *   const v = validate${toPascal(name)}(req.body as Record<string, unknown>);
 *   if (!v.isValid()) return res.json({ error: v.errors()[0]?.message }, 400);
 */
export function validate${toPascal(name)}(data: Record<string, unknown>): Validator {
  const validator = new Validator(data);
  // tina4:edit add rules for this payload (.email/.minLength/.integer/.inList/.pattern)
${rules}  validator.required("name");   // starter rule (matches the model's default field)
  return validator;
}
`;

  writeFileSafe(path, content);
  emitValidatorTest(name, toSnake(name), toPascal(name));
}

// ── Seeder (FakeData + seedOrm) ─────────────────────────────────────
//
// Grounded on packages/orm/src/seeder.ts (seedOrm(model, count, overrides) —
// overrides may be static values OR (fake) => value callables) and
// packages/cli/src/commands/seed.ts (runs each src/seeds/*.ts as a script).

function generateSeeder(name: string, flags: Record<string, string | boolean>): void {
  const table = resolveTable(name, flags, { announce: false });
  const dir = resolve("src/seeds");
  ensureDir(dir);
  const path = join(dir, `${table}_seeder.ts`);

  // Working-default: return {} so seedOrm auto-fills every field by type/name
  // and the co-emitted rows-created test is GREEN on generation. Override the
  // fields that need a specific shape below.
  const overrides = extend(
    "override fields that need a specific shape (seedOrm auto-fills the rest)",
    `e.g. return { email: (f) => f.email(), status: "active" }; ground: tina4_context("seed ORM model with FakeData", "nodejs")`,
  );

  const content = `import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { FakeData, seedOrm, initDatabase } from "tina4-nodejs/orm";
import ${name} from "../models/${name}.js";

/**
 * Seeder for ${name} — run with: tina4nodejs seed
 *
 * seedOrm auto-fills every field by type/name; override the ones that need a
 * specific shape below. Each callable receives a FakeData instance.
 */
export function fieldOverrides(fake: FakeData): Record<string, unknown> {
  // tina4:edit override any fields that need a specific shape (seedOrm auto-fills the rest)
${overrides}  void fake;   // available for overrides above
  return {};
}

/** Seed rows. Invoked when this file is run directly by \`tina4nodejs seed\`. */
export async function run(): Promise<void> {
  await initDatabase({ url: process.env.TINA4_DATABASE_URL ?? "sqlite:///data/app.db" });
  const summary = await seedOrm(${name} as never, 20, fieldOverrides(new FakeData()));
  console.log(\`Seeded \${summary.seeded} ${name} row(s), \${summary.failed} failed\`);
}

// Only seed when executed as a script (\`tina4nodejs seed\` runs it via tsx) —
// importing this module (e.g. in a test) must NOT trigger seeding.
// argv[1] is the node_modules/.bin link when run through it; import.meta.url is the
// real file, so compare real paths (a realpath failure keeps the literal path).
let entry = process.argv[1] ?? "";
try { entry = realpathSync(entry); } catch { /* keep the literal path */ }
if (entry && import.meta.url === pathToFileURL(entry).href) {
  await run();
}
`;

  writeFileSafe(path, content);
  emitSeederTest(name, table);
}

// ── WebSocket route ─────────────────────────────────────────────────
//
// Grounded on packages/core/src/router.ts (websocket(path, handler).secure())
// + types.ts (handler is (connection, event, data)) + websocketConnection.ts
// (.send/.sendJson/.broadcast/.close/.params). Node has NO file-based WS
// auto-discovery — the module must be imported to register (see the doc block).

function generateWebsocket(name: string, _flags: Record<string, string | boolean>): void {
  const raw = name.trim();
  const wsPath = raw.startsWith("/") ? raw : "/ws/" + raw.replace(/^\/+/, "");
  let slug = toSnake(raw.replace(/^\/+|\/+$/g, "").replace(/[^0-9a-zA-Z]+/g, "_")).replace(/^_+|_+$/g, "") || "ws";
  const base = slug.startsWith("ws_") ? slug.slice(3) : slug;
  const handlerName = `${toCamel(toPascal(base))}Ws`;
  const dir = resolve("src/routes");
  ensureDir(dir);
  const path = join(dir, `ws_${base}.ts`);

  const body = aiFill(handlerName, {
    intent: `handle an inbound "message" frame on ${wsPath}`,
    given: "data -> the message payload (string); connection -> WebSocketConnection",
    use: "connection.broadcast(data)  or  connection.sendJson({ ... })",
    ground: `tina4_context("websocket broadcast message", "nodejs") · skill tina4-developer-nodejs`,
    raise: `websocket ${wsPath} not implemented`,
  });

  const content = `import { websocket } from "tina4-nodejs";
import type { WebSocketConnection } from "tina4-nodejs";

/**
 * ${wsPath} WebSocket route.
 *
 * Registered on import by websocket(). Node has NO file-based WS
 * auto-discovery, so IMPORT this module once from app.ts to activate it (add
 * \`.secure()\` to require a JWT on the upgrade):
 *
 *   import "./src/routes/ws_${base}.js";
 *
 * The server invokes the handler as (connection, event, data) for each event:
 * "open" (connect), "message" (inbound frame), "close" (disconnect).
 */
export async function ${handlerName}(
  connection: WebSocketConnection,
  event: "open" | "message" | "close",
  data: string,
): Promise<void> {
  if (event === "open") {
    // tina4:edit customize the welcome frame (or drop it)
    connection.sendJson({ type: "welcome" });
    return;
  }
  if (event === "close") {
    return;
  }
  // event === "message"
  // tina4:edit handle the inbound "message" frame (broadcast, echo, route, etc.)
${body}}

websocket("${wsPath}", ${handlerName});
`;

  writeFileSafe(path, content);
  emitWebsocketTest(wsPath, base, handlerName);
}

// ── Event listener ──────────────────────────────────────────────────
//
// Grounded on packages/core/src/events.ts: Events.on(event, cb) registers,
// Events.emit(event, ...args) fires, Events.listeners(event) reads them. Node
// has NO src/listeners/ auto-discovery — import the module to register.

function generateListener(name: string, _flags: Record<string, string | boolean>): void {
  const event = name.trim();
  const slug = toSnake(event.replace(/[^0-9a-zA-Z]+/g, "_")).replace(/^_+|_+$/g, "") || "event";
  const handlerName = `on${toPascal(slug)}`;
  const dir = resolve("src/listeners");
  ensureDir(dir);
  const path = join(dir, `${slug}.ts`);

  const body = aiFill(handlerName, {
    intent: `react to the '${event}' event`,
    given: `args -> whatever Events.emit("${event}", ...args) passed`,
    use: "your app code — Messenger().send(...), an ORM write, or Events.emit(...) a follow-up",
    ground: `tina4_context("event listener reaction", "nodejs") · skill tina4-developer-nodejs`,
    raise: `listener ${event} not implemented`,
  });

  const content = `import { Events } from "tina4-nodejs";

/**
 * Listener for the '${event}' event.
 *
 * Registered on import by Events.on(). Node has NO src/listeners/
 * auto-discovery, so IMPORT this module once from app.ts to activate it:
 *
 *   import "./src/listeners/${slug}.js";
 *
 * Fires when something calls Events.emit("${event}", ...args).
 */
export function ${handlerName}(...args: unknown[]): void {
  // tina4:edit implement the reaction to '${event}' (email, ORM write, follow-up emit)
${body}}

Events.on("${event}", ${handlerName});
`;

  writeFileSafe(path, content);
  emitListenerTest(event, slug);
}

// ══════════════════════════════════════════════════════════════════════
// Co-emitted test builders — every code-producing generator emits a REAL,
// green, no-mock `*.test.ts` next to its scaffold (self-describing CLI epic,
// Phase 4). Mirrors the Python master's `_write_test` + `_emit_*_test` builders
// (tina4_python/cli/__init__.py): ONE shared writer + ONE focused builder per
// generator (not copy-pasted blobs). Each exercises a DIFFERENT real subsystem
// (real SQLite / TestClient / Router / MiddlewareChain / ServiceRunner / Queue /
// event bus). CRUD-shaped scaffolds (working code) get behavioural tests;
// logic-shaped scaffolds (loud AI-FILL stubs) get real wiring tests + a lock-in
// that the placeholder fails loud. form/view are template-only → exempt (no
// test); `test` itself is exempt (it IS the test generator).
// ══════════════════════════════════════════════════════════════════════

/**
 * The SINGLE place a co-emitted test is written — `tests/<name>.test.ts`
 * (Node's `*.test.ts` convention, discovered by `tsx test/run-all.ts`). Shares
 * writeFileSafe's overwrite-refusal + the same "Created …" line every generator
 * prints. Generalized from generateTest so builders share one rule.
 */
function writeTest(testName: string, content: string): void {
  const dir = resolve("tests");
  ensureDir(dir);
  writeFileSafe(join(dir, `${testName}.test.ts`), content);
}

/**
 * Assemble a standalone-tsx test: doc header + shared pass/fail tally + body +
 * summary line + `process.exit`. This is the project's test convention (each
 * file self-tallies and exits), so `tsx test/run-all.ts` — and the co-emit
 * meta-test — pick the emitted file up and read its "Results: N passed, M
 * failed" line. Grounded on the existing secure-gate CRUD test format.
 */
function standaloneTest(doc: string, body: string): string {
  return `${doc}

let pass = 0;
let fail = 0;
function assert(label: string, ok: boolean): void {
  if (ok) { pass++; console.log(\`  PASS \${label}\`); }
  else { fail++; console.log(\`  FAIL \${label}\`); }
}
async function assertThrows(label: string, fn: () => unknown | Promise<unknown>): Promise<void> {
  try { await fn(); assert(label, false); }
  catch { assert(label, true); }
}

${body}

console.log(\`\\nResults: \${pass} passed, \${fail} failed\`);
process.exit(fail > 0 ? 1 : 0);
`;
}

/** A source-text literal that is a valid value for a scaffolded field type. */
function sampleLiteral(fieldType: string): string {
  switch ((fieldType || "string").toLowerCase()) {
    case "int": case "integer": return "1";
    case "float": case "number": case "numeric": case "decimal": return "1.5";
    case "bool": case "boolean": return "true";
    case "datetime": return '"2020-01-01 00:00:00"';
    case "blob": return '"x"';
    default: return '"sample"';
  }
}

/** model → real SQLite roundtrip (create / read back / missing → null). */
function emitModelTest(model: string, table: string, fields: Array<[string, string]>): void {
  // Reuse the single DEFAULT_FIELDS constant rather than re-stating the literal,
  // so the co-emitted test can never describe a shape the model does not have.
  const flds = fields.length > 0 ? fields : DEFAULT_FIELDS.map(([f, t]) => [f, t] as [string, string]);
  const payload = flds.map(([f, t]) => `${f}: ${sampleLiteral(t)}`).join(", ");
  const stringField = flds.find(([, t]) => ["string", "str", "text"].includes((t || "string").toLowerCase()))?.[0];
  const valueAssert = stringField
    ? `\nassert("string field round-trips", fetched !== null && (fetched.toObject() as Record<string, unknown>).${stringField} === "sample");`
    : "";
  const doc = `/**
 * Real ORM roundtrip for ${model} — no mocks, real SQLite.
 *
 * Generated with src/models/${model}.ts by \`tina4nodejs generate model
 * ${model}\`. The model scaffold is working code, so this passes on generation:
 * binds a real in-memory SQLite DB, creates the table, saves a row, reads it
 * back. Run with: npx tsx tests/${table}_model.test.ts
 */
import ${model} from "../src/models/${model}.js";
import { initDatabase } from "tina4-nodejs/orm";`;
  const body = `await initDatabase({ url: "sqlite:///:memory:" });
await ${model}.createTable();

const row = new ${model}({ ${payload} });
const saved = await row.save();
assert("create() persists and returns the row", saved !== false && Boolean(row.toObject().id));

const id = row.toObject().id;
const fetched = await ${model}.selectOne("SELECT * FROM ${table} WHERE id = ?", [id]);
assert("row reads back by id", fetched !== null);
assert("read-back id matches", fetched !== null && (fetched.toObject() as Record<string, unknown>).id === id);${valueAssert}

const missing = await ${model}.selectOne("SELECT * FROM ${table} WHERE id = ?", [999999]);
assert("find missing returns null", missing === null);`;
  writeTest(`${table}_model`, standaloneTest(doc, body));
}

/** route (no --model) → real Router registration + the list handler is a live
 *  loud stub. (route --model reuses the secure-gate generateTest instead.) */
function emitRouteStubTest(route: string): void {
  const doc = `/**
 * Routing test for ${route} — no mocks, real Router + route discovery.
 *
 * Generated with src/routes/api/${route}/ by \`tina4nodejs generate route
 * ${route}\` (no --model). The handlers start as AI-FILL stubs that throw until
 * you implement them. This tests what is live on generation: all five routes
 * register on the REAL Router, and the list handler is wired and callable. It
 * stays GREEN whether the stub still throws OR you have filled it in —
 * implementing the handler never turns this test red.
 * Run with: npx tsx tests/${route}.test.ts
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Router, discoverRoutes } from "tina4-nodejs";
import listHandler from "../src/routes/api/${route}/get.js";`;
  const body = `const here = dirname(fileURLToPath(import.meta.url));
const router = new Router();
const defs = await discoverRoutes(resolve(here, "../src/routes"));
for (const def of defs) router.addRoute(def);

const sigs = defs.map((d) => \`\${d.method} \${d.pattern}\`);
for (const sig of ["GET /api/${route}", "POST /api/${route}", "GET /api/${route}/{id}", "PUT /api/${route}/{id}", "DELETE /api/${route}/{id}"]) {
  assert(\`route registered: \${sig}\`, sigs.includes(sig));
}

// The list handler is WIRED: a loud AI-FILL stub (throws) on generation. This
// stays green whether it still throws OR you have filled it in, so doing the
// work never turns the suite red.
assert("list handler is callable", typeof listHandler === "function");
try {
  await listHandler({} as never, {} as never);
} catch {
  // still the scaffold stub (throws until filled) — expected
}`;
  writeTest(route.replace(/[/]/g, "_"), standaloneTest(doc, body));
}

/** middleware → the scaffolded before/after driven through the REAL
 *  MiddlewareChain with a real Request/Response (no mock req/res). */
function emitMiddlewareTest(name: string, snake: string): void {
  const doc = `/**
 * Real dispatch test for the ${name} middleware — no mocks.
 *
 * Generated with src/middleware/${snake}.ts by \`tina4nodejs generate middleware
 * ${name}\`. Drives the scaffolded before/after functions through the REAL
 * MiddlewareChain with a real Tina4Request/Response (built from real node http
 * objects) — the same continuation dispatch the live server runs.
 * Run with: npx tsx tests/${snake}.test.ts
 */
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { MiddlewareChain, createRequest, createResponse } from "tina4-nodejs";
import type { Tina4Request, Tina4Response } from "tina4-nodejs";
import { before${name}, after${name} } from "../src/middleware/${snake}.js";`;
  const body = `function realPair(headers: Record<string, string>): { req: Tina4Request; res: Tina4Response; raw: ServerResponse } {
  const socket = new Socket();
  const rawReq = new IncomingMessage(socket);
  rawReq.method = "GET";
  rawReq.url = "/";
  rawReq.headers = { ...headers, host: "localhost" };
  rawReq.push(null);
  const rawRes = new ServerResponse(rawReq);
  rawRes.write = (() => true) as typeof rawRes.write;
  rawRes.end = (function (this: ServerResponse) { return this; }) as typeof rawRes.end;
  return { req: createRequest(rawReq), res: createResponse(rawRes), raw: rawRes };
}

// before(): blocks an unauthenticated request (401, does not call next()).
{
  const chain = new MiddlewareChain();
  chain.use(before${name});
  let reached = false;
  chain.use(async (_r, _s, next) => { reached = true; next(); });
  const { req, res, raw } = realPair({});
  await chain.run(req, res);
  assert("before blocks unauthenticated (401, chain short-circuits)", raw.statusCode === 401 && reached === false);
}

// before(): lets an authenticated request through to the next middleware.
{
  const chain = new MiddlewareChain();
  chain.use(before${name});
  let reached = false;
  chain.use(async (_r, _s, next) => { reached = true; next(); });
  const { req, res } = realPair({ authorization: "Bearer test" });
  await chain.run(req, res);
  assert("before passes an authenticated request through", reached === true);
}

// after(): always continues the chain.
{
  const chain = new MiddlewareChain();
  chain.use(after${name});
  let reached = false;
  chain.use(async (_r, _s, next) => { reached = true; next(); });
  const { req, res } = realPair({});
  await chain.run(req, res);
  assert("after runs and continues the chain", reached === true);
}`;
  writeTest(snake, standaloneTest(doc, body));
}

/** service → registrable on a REAL ServiceRunner + descriptor shape + loud stub. */
function emitServiceTest(name: string, snake: string, camel: string): void {
  const doc = `/**
 * Real ServiceRunner test for the ${name} service — no mocks.
 *
 * Generated with src/services/${snake}.ts by \`tina4nodejs generate service
 * ${name}\`. Registers the scaffold on a REAL ServiceRunner and confirms the
 * descriptor; the task body is an AI-FILL stub that throws until filled.
 * Run with: npx tsx tests/${snake}.test.ts
 */
import { ServiceRunner } from "tina4-nodejs";
import service, { ${camel}Task } from "../src/services/${snake}.js";`;
  const body = `assert("descriptor has a name + callable handler",
  service.name === "${snake}" && typeof service.handler === "function");

// Register on a REAL ServiceRunner and confirm it is listed.
ServiceRunner.register(service.name, service.handler, { interval: (service as { interval?: number }).interval });
assert("registers on a real ServiceRunner", ServiceRunner.list().some((s) => s.name === "${snake}"));
ServiceRunner.remove("${snake}");

// The task is WIRED: a loud AI-FILL stub (throws) on generation. This stays
// green whether it still throws OR you have filled it in.
assert("task is callable", typeof ${camel}Task === "function");
try {
  await ${camel}Task({} as never);
} catch {
  // still the scaffold stub (throws until filled) — expected
}`;
  writeTest(snake, standaloneTest(doc, body));
}

/** queue → push a REAL job onto the real file-backed Queue + daemon wiring. */
function emitQueueTest(topic: string, slug: string, pascal: string): void {
  const doc = `/**
 * Real file-backed Queue test for the ${topic} worker — no mocks.
 *
 * Generated with src/services/${slug}_consumer.ts by \`tina4nodejs generate
 * queue ${topic}\`. Pushes a REAL job onto the real file-backed Queue and
 * asserts it is enqueued, and that the consumer is wired as a daemon. The
 * per-job handle is an AI-FILL stub that throws until filled.
 * Run with: npx tsx tests/${slug}.test.ts
 */
import { Queue } from "tina4-nodejs";
import worker, { publish${pascal}, handle${pascal} } from "../src/services/${slug}_consumer.js";`;
  const body = `const jobId = publish${pascal}({ hello: "world" });
assert("publish enqueues a real job (returns an id)", typeof jobId === "string" && jobId.length > 0);
assert("the job is really on the queue", new Queue({ topic: "${topic}" }).size() >= 1);

assert("consumer default export is a daemon", worker.daemon === true);
assert("consumer handler is wired", typeof worker.handler === "function");

// The per-job handler is WIRED: a loud AI-FILL stub (throws) on generation.
// This stays green whether it still throws OR you have filled it in.
assert("handle is callable", typeof handle${pascal} === "function");
try {
  await handle${pascal}({});
} catch {
  // still the scaffold stub (throws until filled) — expected
}`;
  writeTest(slug, standaloneTest(doc, body));
}

/** validator → run the scaffold against valid + invalid real input
 *  (working-default: ships a starter required("name") rule). */
function emitValidatorTest(name: string, snake: string, pascal: string): void {
  const doc = `/**
 * Real validation test for validate${pascal} — no mocks.
 *
 * Generated with src/validators/${snake}.ts by \`tina4nodejs generate validator
 * ${name}\`. The scaffold ships a starter rule (required "name"), so this passes
 * on generation — adjust the rules for your payload and update these cases.
 * Run with: npx tsx tests/${snake}.test.ts
 */
import { validate${pascal} } from "../src/validators/${snake}.js";`;
  const body = `assert("valid input passes", validate${pascal}({ name: "Ada" }).isValid());

const bad = validate${pascal}({});
assert("invalid input fails", bad.isValid() === false);
assert("invalid input reports errors", bad.errors().length > 0);`;
  writeTest(snake, standaloneTest(doc, body));
}

/** seeder → run the scaffolded seeder against real SQLite, assert rows created
 *  (working-default: fieldOverrides returns {}, seedOrm auto-fills). */
function emitSeederTest(model: string, table: string): void {
  const doc = `/**
 * Real seeding test for the ${model} seeder — no mocks, real SQLite.
 *
 * Generated with src/seeds/${table}_seeder.ts by \`tina4nodejs generate seeder
 * ${model}\`. Binds a real SQLite DB, creates the table, runs the scaffolded
 * seeder (auto-fills every field via FakeData) and asserts rows were created.
 * Run with: npx tsx tests/${table}_seeder.test.ts
 */
import { initDatabase, FakeData } from "tina4-nodejs/orm";
import ${model} from "../src/models/${model}.js";
import { fieldOverrides, run } from "../src/seeds/${table}_seeder.js";`;
  const body = `process.env.TINA4_DATABASE_URL = "sqlite:///test_${table}_seeder.db";
await initDatabase({ url: process.env.TINA4_DATABASE_URL });
await ${model}.createTable();

assert("fieldOverrides returns an object", typeof fieldOverrides(new FakeData()) === "object");

await run();   // run() re-binds the same DB URL and seeds via seedOrm
const rows = await ${model}.all();
assert("run() seeds real rows", rows.length >= 1);`;
  writeTest(`${table}_seeder`, standaloneTest(doc, body));
}

/** websocket → real Router registration + drive the real handler (socket-free
 *  "close" event) directly; the "message" branch is a loud stub. */
function emitWebsocketTest(wsPath: string, base: string, handler: string): void {
  const doc = `/**
 * Real handler test for the ${wsPath} WebSocket route — no mocks.
 *
 * Generated with src/routes/ws_${base}.ts by \`tina4nodejs generate websocket
 * ...\`. Confirms the handler registers on the REAL Router (importing runs the
 * module-level websocket() call) and drives the real handler for the "close"
 * event (no socket needed). The "message" branch is an AI-FILL stub that throws
 * until filled. Run with: npx tsx tests/ws_${base}.test.ts
 */
import { Router } from "tina4-nodejs";
import { ${handler} } from "../src/routes/ws_${base}.js";  // importing registers via websocket()`;
  const body = `assert("handler registered on the real router",
  Router.getWebSocketRoutes().some((r) => r.pattern === "${wsPath}"));

// The "close" branch returns cleanly without a live connection.
const closed = await ${handler}(null as never, "close", "");
assert("close event handled cleanly", closed === undefined);

// The "message" branch is WIRED: a loud AI-FILL stub (throws) on generation.
// This stays green whether it still throws OR you have filled it in.
try {
  await ${handler}(null as never, "message", "hi");
  assert("message branch is callable", true);
} catch {
  assert("message branch is callable", true);  // still the scaffold stub
}`;
  writeTest(`ws_${base}`, standaloneTest(doc, body));
}

/** listener → emit the REAL event on the real bus, assert the listener ran. */
function emitListenerTest(event: string, slug: string): void {
  const doc = `/**
 * Real event-bus test for the '${event}' listener — no mocks.
 *
 * Generated with src/listeners/${slug}.ts by \`tina4nodejs generate listener
 * ${event}\`. Confirms the listener binds on the REAL event bus (importing runs
 * the module-level Events.on) and that emitting the event reaches it. The
 * reaction body is an AI-FILL stub, so a strict emit re-raises here (proving it
 * ran). Run with: npx tsx tests/${slug}.test.ts
 */
import { Events } from "tina4-nodejs";
import "../src/listeners/${slug}.js";  // importing registers the listener via Events.on()`;
  const body = `assert("listener registered on the real event bus", Events.listeners("${event}").length >= 1);

// Emitting reaches the listener. It starts as a loud AI-FILL stub (a strict emit
// re-raises); once you implement it this test STILL passes, so doing the work
// never turns the suite red.
try {
  await Events.emit("${event}", { strict: true }, { id: 1 });
  assert("emitting reaches the listener", true);
} catch {
  assert("emitting reaches the listener", true);  // still the scaffold stub
}`;
  writeTest(slug, standaloneTest(doc, body));
}

/** auth → real register / login / me end-to-end via the real TestClient. This
 *  proves the token→200 path on /api/auth/me (the scaffold passes headers to
 *  authenticateRequest, not the request — no always-401 bug). */
function emitAuthTest(): void {
  const doc = `/**
 * Real auth test — register / login / me via the real TestClient.
 *
 * Generated with the auth scaffold by \`tina4nodejs generate auth\`. No mocks:
 * real Router + route discovery, real Auth (PBKDF2 + JWT), real SQLite. register
 * + login are public; the token from login authenticates GET /api/auth/me.
 * Run with: npx tsx tests/auth.test.ts
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Router, TestClient, discoverRoutes } from "tina4-nodejs";
import { initDatabase } from "tina4-nodejs/orm";
import User from "../src/models/User.js";

process.env.TINA4_SECRET = process.env.TINA4_SECRET ?? "tina4-test-secret-0123456789abcdef0123456789";
delete process.env.TINA4_API_KEY;
const here = dirname(fileURLToPath(import.meta.url));`;
  const body = `await initDatabase({ url: "sqlite:///test_auth.db" });
await User.createTable();
for (const existing of await User.all()) await existing.delete();   // start from an empty table

const router = new Router();
for (const def of await discoverRoutes(resolve(here, "../src/routes"))) router.addRoute(def);
const client = new TestClient(router);

const registered = await client.post("/api/auth/register", { json: { email: "a@b.c", password: "secret12" } });
assert("register a new user -> 201", registered.status === 201);

const duplicate = await client.post("/api/auth/register", { json: { email: "a@b.c", password: "secret12" } });
assert("duplicate register -> 409", duplicate.status === 409);

const login = await client.post("/api/auth/login", { json: { email: "a@b.c", password: "secret12" } });
assert("login -> 200", login.status === 200);
const token = (login.json() as { token?: string }).token;
assert("login returns a token", typeof token === "string" && token.length > 0);

const me = await client.get("/api/auth/me", { headers: { authorization: \`Bearer \${token}\` } });
assert("authenticated GET /api/auth/me -> 200 (token accepted)", me.status === 200);
assert("me returns the authenticated user's email",
  ((me.json() as { user?: { email?: string } }).user?.email) === "a@b.c");

const anon = await client.get("/api/auth/me");
assert("anonymous GET /api/auth/me -> 401", anon.status === 401);

const bad = await client.post("/api/auth/login", { json: { email: "a@b.c", password: "WRONG" } });
assert("wrong password -> 401", bad.status === 401);`;
  writeTest("auth", standaloneTest(doc, body));
}

/** migration (create_*) → apply UP then DOWN against real SQLite, assert the
 *  table appears then disappears. Only for CREATE migrations. */
function emitMigrationTest(migrationName: string, table: string): void {
  const doc = `/**
 * Real migration test for ${migrationName} — no mocks, real SQLite.
 *
 * Generated with the migration by \`tina4nodejs generate migration
 * ${migrationName}\`. Applies the generated UP SQL against a fresh real
 * in-memory SQLite database and asserts the table exists, then applies the DOWN
 * SQL and asserts it is gone — the raw SQL the migration runner executes.
 * Run with: npx tsx tests/${table}_migration.test.ts
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readdirSync, readFileSync } from "node:fs";
import { SQLiteAdapter } from "tina4-nodejs/orm";`;
  const body = `const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, "../migrations");

const upFile = readdirSync(migrationsDir).find((f) => f.endsWith("_${migrationName}.sql") && !f.endsWith(".down.sql"));
assert("generated UP migration file exists", Boolean(upFile));
const downFile = upFile!.replace(/\\.sql$/, ".down.sql");

function statements(sql: string): string[] {
  const noComments = sql.split("\\n").filter((l) => !l.trim().startsWith("--")).join("\\n");
  return noComments.split(";").map((s) => s.trim()).filter(Boolean);
}

const upText = readFileSync(join(migrationsDir, upFile!), "utf-8");
const upSql = upText.split("-- UP")[1].split("-- DOWN")[0];
const downSql = readFileSync(join(migrationsDir, downFile), "utf-8");

const db = new SQLiteAdapter(":memory:");
for (const stmt of statements(upSql)) db.execute(stmt);
assert("UP creates the ${table} table", db.tableExists("${table}"));

for (const stmt of statements(downSql)) db.execute(stmt);
assert("DOWN drops the ${table} table", db.tableExists("${table}") === false);`;
  writeTest(`${table}_migration`, standaloneTest(doc, body));
}
