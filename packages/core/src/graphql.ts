/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Tina4 GraphQL — Zero-dependency GraphQL engine.
 *
 * Recursive-descent parser, schema builder, and query executor.
 *
 *   import { GraphQL } from "@tina4/core";
 *
 *   const gql = new GraphQL();
 *   gql.addType("User", { id: { type: "ID" }, name: { type: "String" } });
 *   gql.addQuery("user", { id: "ID!" }, "User", (root, args) => getUser(args.id));
 *   const result = gql.execute('{ user(id: "1") { name } }');
 *
 * Supported:
 *   - Queries, mutations
 *   - Variables, default values
 *   - Aliases
 *   - Nested selections
 *   - List types ([Type])
 *   - Non-null types (Type!)
 *   - Error capture (resolver exceptions become GraphQL errors)
 */

import { Log } from "./logger.js";
import { isDebugMode } from "./errorOverlay.js";
import { Router, type RouteRef } from "./router.js";
import { rawJsonBody } from "./request.js";
import type { Tina4Request, Tina4Response } from "./types.js";

// ── Types ────────────────────────────────────────────────────

export interface GraphQLField {
  type: string;
  description?: string;
}

export type ResolverFn = (
  root: unknown,
  args: Record<string, unknown>,
  context?: Record<string, unknown>,
) => unknown;

export interface GraphQLResult {
  data: Record<string, unknown> | null;
  errors?: Array<{ message: string; path?: string[] }>;
}

// ── Token ────────────────────────────────────────────────────

interface Token {
  type: string;
  value: string;
  pos: number;
}

const TOKEN_PATTERNS: Array<[string, RegExp]> = [
  ["SPREAD", /\.\.\./y],
  ["LBRACE", /\{/y],
  ["RBRACE", /\}/y],
  ["LPAREN", /\(/y],
  ["RPAREN", /\)/y],
  ["LBRACKET", /\[/y],
  ["RBRACKET", /\]/y],
  ["COLON", /:/y],
  ["BANG", /!/y],
  ["EQUALS", /=/y],
  ["AT", /@/y],
  ["DOLLAR", /\$/y],
  ["STRING", /"(?:[^"\\]|\\.)*"/y],
  ["NUMBER", /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y],
  ["BOOL", /\b(?:true|false)\b/y],
  ["NULL", /\bnull\b/y],
  ["NAME", /[_a-zA-Z]\w*/y],
  // GraphQL spec 2.1.7: a comma is insignificant, exactly like whitespace. It
  // used to be a COMMA token that only the argument and variable loops
  // consumed, so a comma between fields or list values was a parse error.
  ["SKIP", /[\s,]+/y],
  ["COMMENT", /#[^\n]*/y],
];

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let pos = 0;

  while (pos < source.length) {
    let matched = false;

    for (const [type, regex] of TOKEN_PATTERNS) {
      regex.lastIndex = pos;
      const m = regex.exec(source);
      if (m) {
        if (type !== "SKIP" && type !== "COMMENT") {
          tokens.push({ type, value: m[0], pos });
        }
        pos = regex.lastIndex;
        matched = true;
        break;
      }
    }

    if (!matched) {
      throw new ParseError(`Unexpected character: ${source[pos]} at position ${pos}`);
    }
  }

  return tokens;
}

// ── Parser ───────────────────────────────────────────────────

export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

interface ParsedField {
  kind: "field";
  name: string;
  alias: string | null;
  args: Record<string, unknown>;
  directives: ParsedDirective[];
  selections: ParsedSelection[] | null;
}

interface ParsedFragmentSpread {
  kind: "fragment_spread";
  name: string;
  directives: ParsedDirective[];
}

interface ParsedInlineFragment {
  kind: "inline_fragment";
  on: string | null;
  directives: ParsedDirective[];
  selections: ParsedSelection[];
}

interface ParsedDirective {
  name: string;
  args: Record<string, unknown>;
}

interface ParsedOperation {
  kind: "operation";
  operation: string;
  name: string | null;
  variables: ParsedVariableDef[];
  directives: ParsedDirective[];
  selections: ParsedSelection[];
}

interface ParsedFragment {
  kind: "fragment";
  name: string;
  on: string;
  directives: ParsedDirective[];
  selections: ParsedSelection[];
}

interface ParsedVariableDef {
  name: string;
  type: string;
  default: unknown;
}

type ParsedSelection = ParsedField | ParsedFragmentSpread | ParsedInlineFragment;
type ParsedDefinition = ParsedOperation | ParsedFragment;

class Parser {
  private tokens: Token[];
  private pos: number;
  // F2: bound the parser's own recursion. A deeply nested query
  // ("{a{a{a...}}}") otherwise recurses in parseSelectionSet until the call
  // stack overflows — BEFORE the execution-time depth guard can run. Reusing
  // TINA4_GRAPHQL_MAX_DEPTH keeps parse and execution on one bound.
  private depth = 0;
  private readonly maxDepth: number;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
    this.pos = 0;
    this.maxDepth = graphqlMaxDepth();
  }

  peek(): Token | null {
    return this.pos < this.tokens.length ? this.tokens[this.pos] : null;
  }

  advance(): Token {
    const t = this.tokens[this.pos];
    this.pos++;
    return t;
  }

  expect(type: string, value?: string): Token {
    const t = this.peek();
    if (!t || t.type !== type || (value !== undefined && t.value !== value)) {
      const expected = value ? `${type}(${value})` : type;
      const got = t ? `${t.type}(${t.value})` : "EOF";
      throw new ParseError(`Expected ${expected}, got ${got}`);
    }
    return this.advance();
  }

  match(type: string, value?: string): Token | null {
    const t = this.peek();
    if (t && t.type === type && (value === undefined || t.value === value)) {
      return this.advance();
    }
    return null;
  }

  parse(): { definitions: ParsedDefinition[] } {
    const doc: { definitions: ParsedDefinition[] } = { definitions: [] };
    while (this.pos < this.tokens.length) {
      doc.definitions.push(this.parseDefinition());
    }
    return doc;
  }

  private parseDefinition(): ParsedDefinition {
    const t = this.peek();
    if (t && t.type === "NAME" && t.value === "fragment") {
      return this.parseFragment();
    }
    return this.parseOperation();
  }

  private parseFragment(): ParsedFragment {
    this.expect("NAME", "fragment");
    const name = this.expect("NAME").value;
    this.expect("NAME", "on");
    const typeName = this.expect("NAME").value;
    const directives = this.parseDirectives();
    const selections = this.parseSelectionSet();
    return {
      kind: "fragment",
      name,
      on: typeName,
      directives,
      selections,
    };
  }

  private parseOperation(): ParsedOperation {
    const t = this.peek();
    let opType = "query";
    let name: string | null = null;
    let variables: ParsedVariableDef[] = [];

    if (t && t.type === "NAME" && (t.value === "query" || t.value === "mutation")) {
      opType = this.advance().value;
      if (this.peek() && this.peek()!.type === "NAME") {
        name = this.advance().value;
      }
      if (this.match("LPAREN")) {
        variables = this.parseVariableDefs();
        this.expect("RPAREN");
      }
    }

    const directives = this.parseDirectives();
    const selections = this.parseSelectionSet();

    return {
      kind: "operation",
      operation: opType,
      name,
      variables,
      directives,
      selections,
    };
  }

  private parseSelectionSet(): ParsedSelection[] {
    this.depth++;
    if (this.maxDepth > 0 && this.depth > this.maxDepth) {
      throw new Error(`Query exceeds maximum depth of ${this.maxDepth}`);
    }
    try {
      return this.parseSelectionSetInner();
    } finally {
      this.depth--;
    }
  }

  private parseSelectionSetInner(): ParsedSelection[] {
    this.expect("LBRACE");
    const selections: ParsedSelection[] = [];
    while (!this.match("RBRACE")) {
      if (this.match("SPREAD")) {
        const next = this.peek();
        if (next && next.type === "NAME" && next.value === "on") {
          // Inline fragment: ... on Type { ... }
          this.advance();
          const typeName = this.expect("NAME").value;
          const directives = this.parseDirectives();
          const sels = this.parseSelectionSet();
          selections.push({ kind: "inline_fragment", on: typeName, directives, selections: sels });
        } else if (next && next.type === "LBRACE") {
          // Inline fragment without type condition: ... { ... }
          const directives = this.parseDirectives();
          const sels = this.parseSelectionSet();
          selections.push({ kind: "inline_fragment", on: null, directives, selections: sels });
        } else {
          // Fragment spread: ...FragmentName
          const name = this.expect("NAME").value;
          const directives = this.parseDirectives();
          selections.push({ kind: "fragment_spread", name, directives });
        }
      } else {
        selections.push(this.parseField());
      }
    }
    return selections;
  }

  private parseField(): ParsedField {
    const nameToken = this.expect("NAME");
    let name = nameToken.value;
    let alias: string | null = null;

    if (this.match("COLON")) {
      alias = name;
      name = this.expect("NAME").value;
    }

    let args: Record<string, unknown> = {};
    if (this.match("LPAREN")) {
      args = this.parseArguments();
      this.expect("RPAREN");
    }

    const directives = this.parseDirectives();

    let selections: ParsedSelection[] | null = null;
    if (this.peek() && this.peek()!.type === "LBRACE") {
      selections = this.parseSelectionSet();
    }

    return {
      kind: "field",
      name,
      alias,
      args,
      directives,
      selections,
    };
  }

  private parseArguments(): Record<string, unknown> {
    const args: Record<string, unknown> = {};
    while (this.peek() && this.peek()!.type !== "RPAREN") {
      const name = this.expect("NAME").value;
      this.expect("COLON");
      args[name] = this.parseValue();
    }
    return args;
  }

  private parseValue(): unknown {
    const t = this.peek();
    if (!t) throw new ParseError("Unexpected EOF in value");

    if (t.type === "STRING") {
      this.advance();
      return t.value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    if (t.type === "NUMBER") {
      this.advance();
      return t.value.includes(".") || t.value.toLowerCase().includes("e")
        ? parseFloat(t.value)
        : parseInt(t.value, 10);
    }
    if (t.type === "BOOL") {
      this.advance();
      return t.value === "true";
    }
    if (t.type === "NULL") {
      this.advance();
      return null;
    }
    if (t.type === "NAME") {
      this.advance();
      return t.value;
    }
    if (t.type === "DOLLAR") {
      this.advance();
      const name = this.expect("NAME").value;
      return { $var: name };
    }
    if (t.type === "LBRACKET") {
      this.advance();
      const items: unknown[] = [];
      while (!this.match("RBRACKET")) {
        items.push(this.parseValue());
      }
      return items;
    }
    if (t.type === "LBRACE") {
      this.advance();
      const obj: Record<string, unknown> = {};
      while (!this.match("RBRACE")) {
        const key = this.expect("NAME").value;
        this.expect("COLON");
        obj[key] = this.parseValue();
      }
      return obj;
    }

    throw new ParseError(`Unexpected token: ${t.type}(${t.value})`);
  }

  private parseDirectives(): ParsedDirective[] {
    const directives: ParsedDirective[] = [];
    while (this.peek() && this.peek()!.type === "AT") {
      this.advance();
      const name = this.expect("NAME").value;
      let args: Record<string, unknown> = {};
      if (this.match("LPAREN")) {
        args = this.parseArguments();
        this.expect("RPAREN");
      }
      directives.push({ name, args });
    }
    return directives;
  }

  private parseVariableDefs(): ParsedVariableDef[] {
    const defs: ParsedVariableDef[] = [];
    while (this.peek() && this.peek()!.type === "DOLLAR") {
      this.advance();
      const name = this.expect("NAME").value;
      this.expect("COLON");
      const typeName = this.parseTypeRef();
      let defaultVal: unknown = undefined;
      if (this.match("EQUALS")) {
        defaultVal = this.parseValue();
      }
      defs.push({ name, type: typeName, default: defaultVal });
    }
    return defs;
  }

  private parseTypeRef(): string {
    let t: string;
    if (this.match("LBRACKET")) {
      const inner = this.parseTypeRef();
      this.expect("RBRACKET");
      t = `[${inner}]`;
    } else {
      t = this.expect("NAME").value;
    }
    if (this.match("BANG")) {
      t += "!";
    }
    return t;
  }
}

// ── Schema ───────────────────────────────────────────────────

interface QueryConfig {
  args: Record<string, string>;
  returnType: string;
  resolver: ResolverFn;
}

// ── Env-driven config ────────────────────────────────────────

/**
 * URL the GraphQL handler should be mounted at.
 * `TINA4_GRAPHQL_ENDPOINT` overrides the default `/graphql`.
 */
export function graphqlEndpoint(): string {
  const raw = (process.env.TINA4_GRAPHQL_ENDPOINT ?? "").trim();
  if (raw.length === 0) return "/graphql";
  return raw.startsWith("/") ? raw : `/${raw}`;
}

/**
 * Whether to auto-generate the schema from registered ORM models.
 * `TINA4_GRAPHQL_AUTO_SCHEMA=true` (default) lets the dev server build a
 * usable schema with no manual wiring; set to `false` to require explicit
 * `addType` / `addQuery` calls.
 */
export function graphqlAutoSchemaEnabled(): boolean {
  const raw = (process.env.TINA4_GRAPHQL_AUTO_SCHEMA ?? "true").trim().toLowerCase();
  return ["true", "1", "yes", "on"].includes(raw);
}

/**
 * Maximum selection-set nesting depth. A deeply nested query (or a circular
 * fragment) would otherwise recurse without bound — a classic GraphQL DoS /
 * stack-overflow vector. `TINA4_GRAPHQL_MAX_DEPTH` overrides the default (50);
 * set `<= 0` to disable the guard. A non-numeric value falls back to 50.
 */
export function graphqlMaxDepth(): number {
  const raw = (process.env.TINA4_GRAPHQL_MAX_DEPTH ?? "50").trim();
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? 50 : n;
}

/**
 * F2: maximum number of expanded selection nodes a single query may request.
 * The depth guard bounds NESTING but not WIDTH: a fragment that spreads another
 * fragment many times (a "fragment bomb") stays shallow while expanding to
 * millions of fields, and a query with thousands of aliases of one field is not
 * deep at all. This budget bounds the expanded selection tree (fragments
 * expanded, aliases counted) so both are rejected before any resolver runs.
 * `TINA4_GRAPHQL_MAX_NODES` overrides the default (1000); `<= 0` disables it.
 */
export function graphqlMaxNodes(): number {
  const raw = (process.env.TINA4_GRAPHQL_MAX_NODES ?? "1000").trim();
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? 1000 : n;
}

/**
 * The value a selection set is applied to. A resolver may return what
 * `db.fetch(...)` returns, a DatabaseResult. It is iterable but not an Array, so
 * the selection set was applied to the result object itself and a list field
 * came back as one empty object. Anything iterable that is not an Array is a
 * list of its items here.
 */
function iterableAsList(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const iterator = (value as { [Symbol.iterator]?: unknown })[Symbol.iterator];
  return typeof iterator === "function" ? Array.from(value as Iterable<unknown>) : value;
}

/** Thrown when a query's expanded selection count exceeds the node budget (F2). */
class ComplexityError extends Error {}

// ── HTTP media type ──────────────────────────────────────────

/** The only request media type the built-in route takes. */
export const JSON_MEDIA_TYPE = "application/json";
const JSON_REQUIRED_MESSAGE = "GraphQL requires a Content-Type of application/json";

/**
 * True when a Content-Type header names exactly `application/json`: the media
 * type before any `;`, trimmed, compared case-insensitively. A substring test is
 * not enough: `text/plain; application/json` contains it, yet a browser treats
 * that value as text/plain and sends it cross-site with no CORS preflight.
 */
export function isJsonMediaType(contentType: unknown): boolean {
  return String(contentType ?? "").split(";", 1)[0]!.trim().toLowerCase() === JSON_MEDIA_TYPE;
}

/**
 * The GraphQL request object from the JSON body text: `{}` for JSON that is not
 * an object, or null when the body was empty or is not JSON.
 */
function graphqlRequestBody(text: string | undefined): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(text ?? "");
  } catch {
    return null;
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

// ── GraphQL Engine ───────────────────────────────────────────

export class GraphQL {
  private types: Map<string, Record<string, GraphQLField>> = new Map();
  private queries: Map<string, QueryConfig> = new Map();
  private mutations: Map<string, QueryConfig> = new Map();
  /** Object-type field resolvers indexed by `[typeName][fieldName]`. */
  private fieldResolvers: Map<string, Map<string, ResolverFn>> = new Map();

  // ── Class-level resolver registry — 3.13.1 ──────────────────────────
  //
  // Resolvers registered via `GraphQL.resolve("Type", "field", fn)`
  // accumulate here BEFORE any GraphQL instance exists. When `new GraphQL()`
  // runs, the instance drains the registry into its schema. Cross-framework
  // parity with Python @GraphQL.resolve, PHP GraphQL::resolve, Ruby
  // Tina4::GraphQL.resolve.
  private static classResolvers = new Map<string, Map<string, ResolverFn>>();
  private static defaultInstance: GraphQL | null = null;

  /**
   * Maximum selection-set nesting depth (read from `TINA4_GRAPHQL_MAX_DEPTH`,
   * default 50; `<= 0` disables the guard). Public so tests can set it and the
   * dev app can introspect it. Counted per selection level AND per fragment
   * spread / inline fragment, so circular fragments are caught too.
   */
  public maxDepth: number = graphqlMaxDepth();

  /**
   * Maximum expanded selection nodes per query (from `TINA4_GRAPHQL_MAX_NODES`,
   * default 1000; `<= 0` disables). Bounds query WIDTH — fragment bombs and
   * alias explosions — which the depth guard does not. See {@link graphqlMaxNodes}.
   */
  public maxNodes: number = graphqlMaxNodes();

  /**
   * Decorator-style resolver registration.
   *
   * Resolvers may be synchronous OR async (return a Promise) — `execute()`
   * awaits every resolver, so an `async` resolver's value is resolved before
   * the field is serialized. Return a value directly, or `await` your data
   * (e.g. an async DB driver) and the executor will await it for you.
   *
   *     GraphQL.resolve("Query", "products", async (root, args) =>
   *       (await db.fetch("SELECT * FROM products")).records);
   *
   *     GraphQL.resolve("Mutation", "createProduct", async (root, args) => {
   *       const p = new Product(args.input);
   *       await p.save();
   *       return p.toDict();
   *     });
   *
   *     GraphQL.resolve("Product", "reviews", async (product, args) =>
   *       (await db.fetch("SELECT * FROM reviews WHERE product_id = ?", [product.id])).records);
   *
   * Resolvers registered before any GraphQL instance exists accumulate
   * in the class-level registry. `new GraphQL()` drains them into its
   * schema. Resolvers registered after `setDefault(gql)` wire into the
   * live schema immediately.
   */
  static resolve(typeName: string, fieldName: string, resolver: ResolverFn): void {
    let typeMap = GraphQL.classResolvers.get(typeName);
    if (!typeMap) {
      typeMap = new Map();
      GraphQL.classResolvers.set(typeName, typeMap);
    }
    typeMap.set(fieldName, resolver);

    if (GraphQL.defaultInstance) {
      GraphQL.defaultInstance.attachResolver(typeName, fieldName, resolver);
    }
  }

  /**
   * Designate `instance` as the default singleton. Post-startup
   * `GraphQL.resolve()` calls wire into this instance's live schema.
   */
  static setDefault(instance: GraphQL): void {
    GraphQL.defaultInstance = instance;
  }

  /** Test-only — clear the class-level registry. */
  static _clearClassResolvers(): void {
    GraphQL.classResolvers.clear();
    GraphQL.defaultInstance = null;
  }

  constructor() {
    // Drain any resolvers registered via the class-level GraphQL.resolve()
    // BEFORE this instance was constructed.
    for (const [typeName, fields] of GraphQL.classResolvers.entries()) {
      for (const [fieldName, resolver] of fields.entries()) {
        this.attachResolver(typeName, fieldName, resolver);
      }
    }
  }

  /** Wire a single resolver into the live schema. */
  private attachResolver(typeName: string, fieldName: string, resolver: ResolverFn): void {
    if (typeName === "Query") {
      const existing = this.queries.get(fieldName) ?? { args: {}, returnType: "String", resolver };
      existing.resolver = resolver;
      this.queries.set(fieldName, existing);
      return;
    }
    if (typeName === "Mutation") {
      const existing = this.mutations.get(fieldName) ?? { args: {}, returnType: "String", resolver };
      existing.resolver = resolver;
      this.mutations.set(fieldName, existing);
      return;
    }
    // Object-type field resolver
    let typeMap = this.fieldResolvers.get(typeName);
    if (!typeMap) {
      typeMap = new Map();
      this.fieldResolvers.set(typeName, typeMap);
    }
    typeMap.set(fieldName, resolver);
  }

  /**
   * Get the field resolver registered for an object type, if any.
   * Used by the executor during nested field resolution.
   */
  getFieldResolver(typeName: string, fieldName: string): ResolverFn | undefined {
    return this.fieldResolvers.get(typeName)?.get(fieldName);
  }

  /**
   * Return schema metadata for debugging.
   */
  introspect(): Record<string, unknown> {
    const queries: Record<string, unknown> = {};
    for (const [name, config] of Object.entries(this.queries)) {
      queries[name] = { type: (config as any).type, args: (config as any).args ?? {} };
    }
    const mutations: Record<string, unknown> = {};
    for (const [name, config] of Object.entries(this.mutations)) {
      mutations[name] = { type: (config as any).type, args: (config as any).args ?? {} };
    }
    return { types: Object.keys(this.types), queries, mutations };
  }

  /**
   * Register a named type with its fields.
   */
  addType(name: string, fields: Record<string, GraphQLField>): GraphQL {
    this.types.set(name, fields);
    return this;
  }

  /**
   * Register a query resolver.
   */
  addQuery(
    name: string,
    args: Record<string, string>,
    returnType: string,
    resolver: ResolverFn,
  ): GraphQL {
    this.queries.set(name, { args, returnType, resolver });
    return this;
  }

  /**
   * Register a mutation resolver.
   */
  addMutation(
    name: string,
    args: Record<string, string>,
    returnType: string,
    resolver: ResolverFn,
  ): GraphQL {
    this.mutations.set(name, { args, returnType, resolver });
    return this;
  }

  /**
   * Execute a GraphQL query string.
   */
  async execute(query: string, variables?: Record<string, unknown>, context?: Record<string, unknown>): Promise<GraphQLResult> {
    const vars = variables ?? {};
    const ctx = context ?? {};
    const errors: Array<{ message: string; path?: string[] }> = [];

    let doc: { definitions: ParsedDefinition[] };
    try {
      const tokens = tokenize(query);
      const parser = new Parser(tokens);
      doc = parser.parse();
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      return { data: null, errors: [{ message }] };
    }

    // Split definitions into operations and fragments (fragments are named
    // and referenced by spreads, so collect them first).
    const fragments: Map<string, ParsedFragment> = new Map();
    const operations: ParsedOperation[] = [];
    for (const defn of doc.definitions) {
      if (defn.kind === "fragment") {
        fragments.set(defn.name, defn);
      } else {
        operations.push(defn);
      }
    }

    if (operations.length === 0) {
      return { data: null, errors: [{ message: "No operation found" }] };
    }

    const op = operations[0];

    // F2: reject an over-complex query (fragment bomb / alias explosion) before
    // any resolver runs.
    if (this.maxNodes > 0) {
      try {
        this.assertComplexity(op.selections, fragments);
      } catch (e: unknown) {
        if (e instanceof ComplexityError) {
          return { data: null, errors: [{ message: e.message }] };
        }
        throw e;
      }
    }

    const resolvers = op.operation === "query" ? this.queries : this.mutations;

    const invalid = this.validateOperation(op.selections, resolvers, fragments);
    if (invalid.length > 0) {
      return { data: null, errors: invalid };
    }

    // Apply variable defaults
    for (const vdef of op.variables) {
      if (!(vdef.name in vars) && vdef.default !== undefined) {
        vars[vdef.name] = vdef.default;
      }
    }

    const data: Record<string, unknown> = {};
    // Top-level selections start at depth 1.
    const errs = await this.resolveSelectionsInto(op.selections, resolvers, null, vars, ctx, fragments, data, 1);
    errors.push(...errs);

    const result: GraphQLResult = { data };
    if (errors.length > 0) {
      result.errors = errors;
    }
    return result;
  }

  /**
   * Resolve a list of selections and merge results into the `target` dict.
   * Fragment spreads and inline fragments are merged (not nested).
   *
   * `depth` is incremented on every recursive entry (field sub-selections,
   * fragment spreads, inline fragments) and checked against `maxDepth` so an
   * over-deep query or a circular fragment fails with a structured error
   * instead of recursing until the interpreter stack overflows. Top-level
   * starts at depth 1; `maxDepth <= 0` disables the guard.
   */
  /**
   * Count the expanded selection nodes, throwing {@link ComplexityError} past
   * `maxNodes` (F2). Fragment spreads are expanded (so a fragment bomb is
   * counted, not the small unexpanded document) and every field — including
   * each alias — counts once. The count is capped by `maxNodes` and the walk by
   * `maxDepth`, so a circular fragment trips the budget instead of looping and
   * the check itself can never cost more than the budget.
   */
  private assertComplexity(
    selections: ParsedSelection[],
    fragments: Map<string, ParsedFragment>,
  ): void {
    const depthCap = this.maxDepth > 0 ? this.maxDepth : 1000;
    let count = 0;
    const walk = (sels: ParsedSelection[], depth: number): void => {
      if (depth > depthCap) return;
      for (const sel of sels) {
        count++;
        if (count > this.maxNodes) {
          throw new ComplexityError(`Query exceeds maximum complexity of ${this.maxNodes} nodes`);
        }
        if (sel.kind === "fragment_spread") {
          const frag = fragments.get(sel.name);
          if (frag) walk(frag.selections, depth + 1);
        } else if (sel.kind === "inline_fragment") {
          walk(sel.selections, depth + 1);
        } else if (sel.kind === "field" && sel.selections) {
          walk(sel.selections, depth + 1);
        }
      }
    };
    walk(selections, 1);
  }

  private async resolveSelectionsInto(
    selections: ParsedSelection[],
    resolvers: Map<string, QueryConfig>,
    parent: unknown,
    variables: Record<string, unknown>,
    context: Record<string, unknown>,
    fragments: Map<string, ParsedFragment>,
    target: Record<string, unknown>,
    depth: number,
  ): Promise<Array<{ message: string; path?: string[] }>> {
    const errors: Array<{ message: string; path?: string[] }> = [];

    if (this.maxDepth > 0 && depth > this.maxDepth) {
      return [{ message: `Query exceeds maximum depth of ${this.maxDepth}` }];
    }

    for (const sel of selections) {
      // Check directives (@skip, @include, @auth, @role, @guest)
      if (!this.checkDirectives(sel.directives ?? [], variables, context)) continue;

      if (sel.kind === "fragment_spread") {
        const frag = fragments.get(sel.name);
        if (!frag) {
          errors.push({ message: `Fragment not found: ${sel.name}` });
          continue;
        }
        const errs = await this.resolveSelectionsInto(
          frag.selections, resolvers, parent, variables, context, fragments, target, depth + 1,
        );
        errors.push(...errs);
        continue;
      }

      if (sel.kind === "inline_fragment") {
        const errs = await this.resolveSelectionsInto(
          sel.selections, resolvers, parent, variables, context, fragments, target, depth + 1,
        );
        errors.push(...errs);
        continue;
      }

      const [value, errs] = await this.resolveField(sel, resolvers, parent, variables, context, fragments, depth);
      errors.push(...errs);
      const key = sel.alias ?? sel.name;
      target[key] = value;
    }

    return errors;
  }

  // ── HTTP route ─────────────────────────────────────────────

  /**
   * Serve this engine over HTTP: `POST <path>` on the default router. Same
   * route as tina4-php's `register()` and tina4-ruby's `register_route`.
   *
   *   const gql = new GraphQL().fromOrm(Product);
   *   gql.registerRoute();                 // POST /graphql
   *   gql.registerRoute("/api/graphql");   // custom path
   *
   * `path` falls back to `TINA4_GRAPHQL_ENDPOINT`, then `/graphql`; a missing
   * leading `/` is added.
   *
   * The route is public (no bearer token): a resolver that needs a user reads
   * `context.request`. Chain `.secure()` on the returned `RouteRef` to require
   * a token instead.
   *
   * It takes only the `application/json` media type (415 for anything else).
   * A browser sends a cross-site POST without a CORS preflight only as
   * text/plain, form-urlencoded or multipart, so a forged cross-site form
   * cannot reach a resolver. It does NOT opt out of CSRF: with `TINA4_CSRF` on,
   * a browser POST still needs a form token or a bearer token.
   *
   * The body is `{"query": ..., "variables": {...}}`; the reply is the
   * `{data, errors}` envelope `execute()` returns.
   */
  registerRoute(path?: string): RouteRef {
    let endpoint = (path ?? "").trim() || graphqlEndpoint();
    if (!endpoint.startsWith("/")) endpoint = `/${endpoint}`;
    return Router.post(endpoint, async (req: Tina4Request, res: Tina4Response) => {
      if (!isJsonMediaType(req.contentType)) {
        return res.json({ data: null, errors: [{ message: JSON_REQUIRED_MESSAGE }] }, 415);
      }
      // The request parser keeps the JSON text only for a lower-case media type;
      // for any other case it leaves the body as the raw string.
      const body = graphqlRequestBody(rawJsonBody(req) ?? (typeof req.body === "string" ? req.body : undefined));
      if (body === null) {
        return res.json({ data: null, errors: [{ message: "Invalid JSON in request body" }] });
      }
      const variables = body.variables;
      const result = await this.execute(
        typeof body.query === "string" ? body.query : "",
        variables && typeof variables === "object" && !Array.isArray(variables)
          ? variables as Record<string, unknown>
          : {},
        { request: req },
      );
      return res.json(result);
    }).noAuth();
  }

  /**
   * Generate SDL schema string.
   */
  schemaSdl(): string {
    const lines: string[] = [];

    // Types
    for (const [name, fields] of this.types) {
      lines.push(`type ${name} {`);
      for (const [fieldName, field] of Object.entries(fields)) {
        lines.push(`  ${fieldName}: ${field.type}`);
      }
      lines.push("}");
      lines.push("");
    }

    // Query type
    if (this.queries.size > 0) {
      lines.push("type Query {");
      for (const [name, config] of this.queries) {
        const argsStr = this.formatArgs(config.args);
        lines.push(`  ${name}${argsStr}: ${config.returnType}`);
      }
      lines.push("}");
      lines.push("");
    }

    // Mutation type
    if (this.mutations.size > 0) {
      lines.push("type Mutation {");
      for (const [name, config] of this.mutations) {
        const argsStr = this.formatArgs(config.args);
        lines.push(`  ${name}${argsStr}: ${config.returnType}`);
      }
      lines.push("}");
      lines.push("");
    }

    return lines.join("\n");
  }

  /**
   * Auto-generate type, queries, and CRUD mutations from an ORM model class.
   *
   * The model class must have static `tableName` (string) and `fields`
   * (Record<string, { type: string; primaryKey?: boolean }>).
   *
   * Creates:
   *   - A GraphQL type from the model's fields
   *   - Queries: {modelName}(id: ID!): Type, {modelNames}(limit: Int, offset: Int): [Type]
   *   - Mutations: create{ModelName}, update{ModelName}, delete{ModelName}
   *
   * @param modelClass - The model class with static tableName and fields
   * @param adapter - Optional database adapter; if omitted, resolvers will
   *                  import getAdapter from @tina4/orm at call time
   */
  fromOrm(
    modelClass: {
      tableName: string;
      fields: Record<string, { type: string; primaryKey?: boolean }>;
      name?: string;
    },
    adapter?: {
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => T[];
      execute: (sql: string, params?: unknown[]) => unknown;
    },
  ): GraphQL {
    const tableName = modelClass.tableName;
    const fields = modelClass.fields;
    const className = modelClass.name ?? tableName.charAt(0).toUpperCase() + tableName.slice(1);

    // Find primary key
    let pkField = "id";
    for (const [fname, fdef] of Object.entries(fields)) {
      if (fdef.primaryKey) {
        pkField = fname;
        break;
      }
    }

    // Map model field types to GraphQL types
    const gqlFields: Record<string, GraphQLField> = {};
    for (const [fname, fdef] of Object.entries(fields)) {
      let gqlType: string;
      if (fdef.primaryKey) {
        gqlType = "ID";
      } else {
        switch (fdef.type) {
          case "integer":
            gqlType = "Int";
            break;
          case "number":
          case "numeric":
            gqlType = "Float";
            break;
          case "boolean":
            gqlType = "Boolean";
            break;
          case "string":
          case "text":
          case "datetime":
          default:
            gqlType = "String";
            break;
        }
      }
      gqlFields[fname] = { type: gqlType };
    }

    this.addType(className, gqlFields);

    // Build singular/plural names
    const singular = className.charAt(0).toLowerCase() + className.slice(1);
    const plural = singular + "s";

    // Helper to get the adapter (lazy so it works even if adapter is set later)
    const getDb = () => {
      if (adapter) return adapter;
      // Try dynamic import fallback — caller must provide adapter
      throw new Error(
        `GraphQL fromOrm: no database adapter provided for ${className}. Pass an adapter to fromOrm().`,
      );
    };

    // Query: single record by ID
    this.addQuery(singular, { id: "ID!" }, className, (root, args) => {
      const db = getDb();
      const rows = db.query(
        `SELECT * FROM "${tableName}" WHERE "${pkField}" = ?`,
        [args.id],
      );
      return rows.length > 0 ? rows[0] : null;
    });

    // Query: list with pagination
    this.addQuery(
      plural,
      { limit: "Int", offset: "Int" },
      `[${className}]`,
      (root, args) => {
        const db = getDb();
        const limit = (args.limit as number) ?? 10;
        const offset = (args.offset as number) ?? 0;
        return db.query(
          `SELECT * FROM "${tableName}" LIMIT ? OFFSET ?`,
          [limit, offset],
        );
      },
    );

    // Build mutation args (all fields except PK)
    const mutationArgs: Record<string, string> = {};
    for (const [fname, fdef] of Object.entries(fields)) {
      if (fname !== pkField) {
        mutationArgs[fname] = "String";
      }
    }

    // Mutation: create
    this.addMutation(
      `create${className}`,
      mutationArgs,
      className,
      (root, args) => {
        const db = getDb();
        // Declared fields only: the executor passes every argument the query
        // names, declared or not, and each one becomes a column (ADR-0069).
        const fieldNames = Object.keys(args).filter((k) => Object.hasOwn(mutationArgs, k));
        const placeholders = fieldNames.map(() => "?");
        const values = fieldNames.map((f) => args[f]);

        db.execute(
          `INSERT INTO "${tableName}" (${fieldNames.map((f) => `"${f}"`).join(", ")}) VALUES (${placeholders.join(", ")})`,
          values,
        );

        // Fetch the newly created record
        const rows = db.query(
          `SELECT * FROM "${tableName}" ORDER BY "${pkField}" DESC LIMIT 1`,
        );
        return rows.length > 0 ? rows[0] : null;
      },
    );

    // Mutation: update
    const updateArgs: Record<string, string> = { id: "ID!", ...mutationArgs };
    this.addMutation(
      `update${className}`,
      updateArgs,
      className,
      (root, args) => {
        const db = getDb();
        const id = args.id;
        const setClauses: string[] = [];
        const values: unknown[] = [];

        for (const [k, v] of Object.entries(args)) {
          // Declared fields only (see create above).
          if (k !== "id" && Object.hasOwn(mutationArgs, k)) {
            setClauses.push(`"${k}" = ?`);
            values.push(v);
          }
        }

        if (setClauses.length === 0) return null;
        values.push(id);

        db.execute(
          `UPDATE "${tableName}" SET ${setClauses.join(", ")} WHERE "${pkField}" = ?`,
          values,
        );

        const rows = db.query(
          `SELECT * FROM "${tableName}" WHERE "${pkField}" = ?`,
          [id],
        );
        return rows.length > 0 ? rows[0] : null;
      },
    );

    // Mutation: delete
    this.addMutation(
      `delete${className}`,
      { id: "ID!" },
      "Boolean",
      (root, args) => {
        const db = getDb();
        const rows = db.query(
          `SELECT * FROM "${tableName}" WHERE "${pkField}" = ?`,
          [args.id],
        );
        if (rows.length === 0) return false;

        db.execute(
          `DELETE FROM "${tableName}" WHERE "${pkField}" = ?`,
          [args.id],
        );
        return true;
      },
    );

    return this;
  }

  // ── Private helpers ──────────────────────────────────────

  private formatArgs(args: Record<string, string>): string {
    const entries = Object.entries(args);
    if (entries.length === 0) return "";
    const parts = entries.map(([k, v]) => `${k}: ${v}`);
    return `(${parts.join(", ")})`;
  }

  /** Check an operation's selections against the schema; the root fields are its resolvers. */
  private validateOperation(
    selections: ParsedSelection[],
    resolvers: Map<string, QueryConfig>,
    fragments: Map<string, ParsedFragment>,
  ): Array<{ message: string }> {
    const rootFields: Record<string, unknown> = {};
    for (const [rootName, config] of resolvers) rootFields[rootName] = config.returnType;
    return this.validateSelections(selections, rootFields, null, fragments, 1);
  }

  /**
   * Check every selection against the type it is made on, before any resolver runs.
   *
   * Two rules from the GraphQL spec (5.3.1 and 5.3.3). Together they keep a
   * response to the fields the schema declares, whatever the resolver returns:
   *
   *  - a field must be declared on its type. A resolver may return whole rows
   *    (`SELECT *`) or an ORM record holding every column, and a client could
   *    otherwise name any column it holds, a password hash the type leaves out
   *    included;
   *  - a field whose type is an object type needs a selection set. Without one
   *    the resolver's value was sent whole, every column included.
   *
   * `fields` maps the names declared on `typeName` to their types. The root
   * passes its queries or mutations with `typeName` null, and an unknown root
   * field is not an error here (it resolves to null, as before). A type the
   * schema does not declare is not checked, and a field with a type resolver
   * registered for it counts as declared.
   */
  private validateSelections(
    selections: ParsedSelection[],
    fields: Record<string, unknown>,
    typeName: string | null,
    fragments: Map<string, ParsedFragment>,
    depth: number,
  ): Array<{ message: string }> {
    const depthCap = this.maxDepth > 0 ? this.maxDepth : 1000;
    if (depth > depthCap) return [];
    const errors: Array<{ message: string }> = [];
    for (const sel of selections) {
      errors.push(...(sel.kind === "field"
        ? this.validateField(sel, fields, typeName, fragments, depth)
        : this.validateFragment(sel, fields, typeName, fragments, depth)));
    }
    return errors;
  }

  /** Check a fragment's selections against its type condition, or the enclosing type. */
  private validateFragment(
    sel: ParsedFragmentSpread | ParsedInlineFragment,
    fields: Record<string, unknown>,
    typeName: string | null,
    fragments: Map<string, ParsedFragment>,
    depth: number,
  ): Array<{ message: string }> {
    let on: string | null;
    let sub: ParsedSelection[];
    if (sel.kind === "fragment_spread") {
      const frag = fragments.get(sel.name);
      if (!frag) return []; // the executor reports the missing fragment
      on = frag.on;
      sub = frag.selections;
    } else {
      on = sel.on;
      sub = sel.selections ?? [];
    }
    const onFields = typeName !== null && on !== null ? this.types.get(on) : undefined;
    if (onFields !== undefined && on !== null) {
      return this.validateSelections(sub, onFields, on, fragments, depth + 1);
    }
    return this.validateSelections(sub, fields, typeName, fragments, depth + 1);
  }

  /** Check one field: declared on its type, with a selection set when its type is an object type. */
  private validateField(
    sel: ParsedField,
    fields: Record<string, unknown>,
    typeName: string | null,
    fragments: Map<string, ParsedFragment>,
    depth: number,
  ): Array<{ message: string }> {
    const name = sel.name;
    if (name === "__typename") return [];
    if (!Object.prototype.hasOwnProperty.call(fields, name)) {
      if (typeName === null || this.fieldResolvers.get(typeName)?.has(name)) return [];
      return [{ message: `Cannot query field "${name}" on type "${typeName}".` }];
    }
    const raw = fields[name];
    const declared = String(
      (typeof raw === "object" && raw !== null ? (raw as { type?: unknown }).type : raw) ?? "",
    );
    const child = declared.replace(/[!\[\]]/g, "").trim();
    const childFields = this.types.get(child);
    if (childFields === undefined) return [];
    if (!sel.selections || sel.selections.length === 0) {
      return [{ message: `Field "${name}" of type "${declared}" must have a selection of subfields.` }];
    }
    return this.validateSelections(sel.selections, childFields, child, fragments, depth + 1);
  }

  private async resolveField(
    sel: ParsedField,
    resolvers: Map<string, QueryConfig>,
    parent: unknown,
    variables: Record<string, unknown>,
    context: Record<string, unknown> = {},
    fragments: Map<string, ParsedFragment> = new Map(),
    depth: number = 1,
  ): Promise<[unknown, Array<{ message: string; path?: string[] }>]> {
    const errors: Array<{ message: string; path?: string[] }> = [];
    const name = sel.name;
    const args = this.resolveArgs(sel.args, variables);

    // Check directives (@auth, @role, @guest, @skip, @include)
    if (!this.checkDirectives(sel.directives ?? [], variables, context)) {
      return [null, errors];
    }

    let value: unknown = undefined;

    if (parent !== null && parent !== undefined) {
      if (typeof parent === "object" && parent !== null) {
        value = (parent as Record<string, unknown>)[name];
      }
    } else if (resolvers.has(name)) {
      const config = resolvers.get(name)!;

      // Input validation
      const validationErrors = this.validateArgs(args, config.args ?? {}, name);
      if (validationErrors.length > 0) {
        return [null, validationErrors];
      }

      // Inject sub-selections into context for DataLoader/eager-loading
      const ctx = { ...context, __selections: sel.selections ?? [] };
      try {
        // Resolvers may be sync or async. Awaiting a plain value is a no-op;
        // awaiting a Promise (async resolver) resolves it before serialization.
        // A rejected Promise throws here, into the same catch below, so async
        // resolver errors are masked/detailed exactly like sync ones.
        value = await config.resolver(null, args, ctx);
      } catch (e: unknown) {
        // Log the real cause; only surface the detail to the client in debug
        // mode — a resolver exception can carry internal state (DB errors,
        // credentials) that must not leak. The path is always preserved.
        const message = e instanceof Error ? e.message : String(e);
        Log.error(`GraphQL resolver '${name}' failed: ${message}`);
        const detail = isDebugMode() ? message : "Internal server error";
        errors.push({ message: detail, path: [name] });
        return [null, errors];
      }
    }

    if (!sel.selections || sel.selections.length === 0) {
      return [value, errors];
    }

    value = iterableAsList(value);

    if (Array.isArray(value)) {
      const result: Record<string, unknown>[] = [];
      for (const item of value) {
        const obj: Record<string, unknown> = {};
        const errs = await this.resolveSelectionsInto(
          sel.selections, new Map(), item, variables, context, fragments, obj, depth + 1,
        );
        errors.push(...errs);
        result.push(obj);
      }
      return [result, errors];
    }

    if (value !== null && value !== undefined) {
      const obj: Record<string, unknown> = {};
      const errs = await this.resolveSelectionsInto(
        sel.selections, new Map(), value, variables, context, fragments, obj, depth + 1,
      );
      errors.push(...errs);
      return [obj, errors];
    }

    return [null, errors];
  }

  private resolveArgs(
    args: Record<string, unknown>,
    variables: Record<string, unknown>,
  ): Record<string, unknown> {
    const resolved: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === "object" && v !== null && "$var" in v) {
        resolved[k] = variables[(v as { $var: string }).$var];
      } else if (Array.isArray(v)) {
        resolved[k] = v.map((i) => {
          if (typeof i === "object" && i !== null && "$var" in i) {
            return variables[(i as { $var: string }).$var];
          }
          return i;
        });
      } else {
        resolved[k] = v;
      }
    }
    return resolved;
  }

  /**
   * Check directives: @skip, @include, @auth, @role, @guest.
   * Returns true if the field should be included, false to skip.
   */
  private checkDirectives(
    directives: Array<{ name: string; args: Record<string, unknown> }>,
    variables: Record<string, unknown>,
    context: Record<string, unknown> = {},
  ): boolean {
    for (const d of directives) {
      let val = d.args?.if;
      if (typeof val === "object" && val !== null && "$var" in val) {
        val = variables[(val as { $var: string }).$var];
      }

      if (d.name === "skip" && val) return false;
      if (d.name === "include" && !val) return false;

      // Auth: @auth — requires any authenticated user
      if (d.name === "auth" && !context.user) return false;

      // Auth: @role(role: "admin") — requires specific role
      if (d.name === "role") {
        const required = d.args?.role;
        const user = context.user as Record<string, unknown> | undefined;
        const actual = user?.role ?? context.role;
        if (!required || actual !== required) return false;
      }

      // Auth: @guest — only for unauthenticated
      if (d.name === "guest" && context.user) return false;
    }
    return true;
  }

  /**
   * Validate resolved args against declared types.
   */
  private validateArgs(
    args: Record<string, unknown>,
    argConfigs: Record<string, string>,
    fieldName: string,
  ): Array<{ message: string; path?: string[] }> {
    const errors: Array<{ message: string; path?: string[] }> = [];

    for (const [argName, declaredType] of Object.entries(argConfigs)) {
      const parsed = GraphQLType.parse(declaredType);
      const value = args[argName];
      const isNonNull = parsed.kind === "non_null";
      const innerType = isNonNull ? parsed.ofType! : parsed;
      const baseName = innerType.kind === "list" ? "list" : innerType.name;

      if (isNonNull && (value === null || value === undefined || value === "")) {
        errors.push({
          message: `Argument '${argName}' on field '${fieldName}' is required (type: ${declaredType})`,
          path: [fieldName],
        });
        continue;
      }

      if (value === null || value === undefined) continue;

      if (baseName === "list" && Array.isArray(value)) {
        const itemType = innerType.ofType;
        if (itemType) {
          const itemName = itemType.kind === "non_null" ? (itemType.ofType?.name ?? "String") : itemType.name;
          for (let i = 0; i < value.length; i++) {
            if (!this.coerceValue(value[i], itemName)) {
              errors.push({
                message: `Argument '${argName}[${i}]' on field '${fieldName}' expected ${itemName}, got ${typeof value[i]}`,
                path: [fieldName],
              });
            }
          }
        }
        continue;
      }

      if (GraphQLType.SCALARS.includes(baseName)) {
        if (!this.coerceValue(value, baseName)) {
          errors.push({
            message: `Argument '${argName}' on field '${fieldName}' expected type ${baseName}, got ${typeof value}`,
            path: [fieldName],
          });
        }
      }
    }

    return errors;
  }

  private coerceValue(value: unknown, typeName: string): boolean {
    if (typeName === "String" || typeName === "ID") {
      return typeof value === "string" || typeof value === "number";
    }
    if (typeName === "Int") {
      if (typeof value === "boolean") return false;
      if (typeof value === "number") return Number.isInteger(value);
      if (typeof value === "string") return /^-?\d+$/.test(value);
      return false;
    }
    if (typeName === "Float") {
      if (typeof value === "boolean") return false;
      if (typeof value === "number") return true;
      if (typeof value === "string") return !isNaN(parseFloat(value));
      return false;
    }
    if (typeName === "Boolean") {
      return typeof value === "boolean" || value === 0 || value === 1
        || value === "true" || value === "false";
    }
    return true;
  }
}

/**
 * Lightweight GraphQL type wrapper matching Ruby's GraphQLType.
 */
export class GraphQLType {
  static readonly SCALARS = ["String", "Int", "Float", "Boolean", "ID"];

  name: string;
  kind: string;
  ofType: GraphQLType | null;

  constructor(name: string, kind: string = "object", ofType: GraphQLType | null = null) {
    this.name = name;
    this.kind = kind;
    this.ofType = ofType;
  }

  /**
   * Parse a GraphQL type string like "String", "String!", "[Int!]!".
   */
  static parse(typeStr: string): GraphQLType {
    const s = String(typeStr).trim();
    if (s.endsWith("!")) {
      const inner = GraphQLType.parse(s.slice(0, -1));
      return new GraphQLType(s, "non_null", inner);
    }
    if (s.startsWith("[") && s.endsWith("]")) {
      const inner = GraphQLType.parse(s.slice(1, -1));
      return new GraphQLType(s, "list", inner);
    }
    if (GraphQLType.SCALARS.includes(s)) {
      return new GraphQLType(s, "scalar");
    }
    return new GraphQLType(s, "object");
  }
}
