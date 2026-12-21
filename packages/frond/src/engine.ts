/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Tina4 Frond Engine — Lexer, parser, and runtime.
 * Zero-dependency Twig-like template engine.
 * Supports: variables, filters, if/elseif/else/endif, for/else/endfor,
 * extends/block, include, macro, set, comments, whitespace control, tests.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync, existsSync, statSync, realpathSync } from "node:fs";
import { join, resolve, isAbsolute, sep } from "node:path";

// ── Types ──────────────────────────────────────────────────────

export type FilterFn = (value: unknown, ...args: unknown[]) => unknown;
export type TestFn = (value: unknown) => boolean;

/** A minimal request shape a {% live %} data provider receives. */
export interface LiveRequest {
  headers?: Record<string, unknown>;
  params?: Record<string, string>;
}
/** A {% live %} data provider — re-runs with the live request each refresh. */
export type LiveProvider = (req: LiveRequest) => Record<string, unknown>;
/** Result of respondLive — a pure {status, body} descriptor a route applies. */
export interface LiveResponse {
  status: number;
  body: string;
}
/** WebSocket broadcaster hook wired by @tina4/core so pushLive can broadcast. */
export type LiveBroadcaster = (wsPath: string | null, name: string, envelope: string) => void;

/** Marker class for strings that should not be auto-escaped. */
class SafeString {
  constructor(public value: string) {}
  toString() { return this.value; }
}

/**
 * Every tag that OPENS a construct.
 *
 * An unknown tag is a typo, and 3.13.89 makes it throw rather than render its
 * body: a mistyped guard -- {% iff is_admin %} instead of {% if is_admin %} --
 * used to render the gated content UNCONDITIONALLY, so a reviewer saw a guard
 * that was not there. Twig and Jinja2 both raise on an unknown tag; Frond now
 * does too. There is no user-extension point for tags in any of the four
 * frameworks, so an unknown name is always a mistake, never a plugin.
 */
const KNOWN_TAGS = new Set([
  "autoescape", "block", "cache", "extends", "for", "from", "if", "import",
  "include", "live", "macro", "raw", "set", "spaceless",
]);

/**
 * Terminators and branch keywords. These reach the tag dispatch only when stray
 * (their own collector consumes them in the normal case), and a stray one keeps
 * the old render-nothing behaviour -- see the comment at the throw.
 */
const TERMINATOR_TAGS = new Set([
  "elif", "else", "elseif", "endautoescape", "endblock", "endcache", "endfor",
  "endif", "endlive", "endmacro", "endraw", "endset", "endspaceless",
]);

/**
 * Author-written tags the sandbox allow-list governs. Mirrors Python's
 * _GATEABLE_TAGS, PHP's GATEABLE_TAGS and Ruby's GATEABLE_TAGS. A tag absent from
 * this set is structural, not an author capability, and is never gated -- `block`
 * and `extends` are template inheritance, and `raw` is consumed by the tokenizer.
 * Both spellings of set ({% set x = 1 %} and {% set x %}...{% endset %}) dispatch
 * under "set", so one entry covers the pair.
 */
const GATEABLE_TAGS = new Set([
  "autoescape", "cache", "for", "from", "if", "import", "include", "live",
  "macro", "set", "spaceless",
]);

/**
 * Gateable tags that OWN A BODY, mapped to the terminator closing it. A denied tag
 * has to consume its body or the body's tokens render at the top level, leaking
 * exactly the content the sandbox denied.
 */
const BLOCK_TAG_ENDS: Record<string, string> = {
  autoescape: "endautoescape",
  cache: "endcache",
  for: "endfor",
  if: "endif",
  live: "endlive",
  macro: "endmacro",
  set: "endset",
  spaceless: "endspaceless",
};


/**
 * Serialize a value to compact JSON text that is always valid JSON.
 *
 * Never throws and never returns an empty string. JSON.stringify already maps a
 * non-finite number to null, but it returns the VALUE `undefined` for undefined,
 * a function, or a symbol, and it throws on a BigInt or a circular structure --
 * all four of which would otherwise reach the page as nothing or as a crash.
 */
function jsonText(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? "null" : text;
  } catch {
    // Only reached when the happy path threw, so a well-formed payload never
    // pays for the walk.
    const seen = new WeakSet<object>();
    const text = JSON.stringify(value, (_key, v) => {
      if (typeof v === "bigint") return v.toString();
      if (typeof v === "object" && v !== null) {
        if (seen.has(v)) return null;
        seen.add(v);
      }
      return v;
    });
    return text === undefined ? "null" : text;
  }
}

const JSON_UNSAFE_RE = /[<>&'\u2028\u2029]/g;
const JSON_UNSAFE_MAP: Record<string, string> = {
  "<": "\\u003c", ">": "\\u003e", "&": "\\u0026", "'": "\\u0027",
  "\u2028": "\\u2028", "\u2029": "\\u2029",
};

/**
 * Serialize to JSON that is valid JSON, valid JavaScript, and safe in HTML.
 *
 * THE cross-framework contract for json_encode / to_json / tojson. Keep the four
 * implementations byte-identical; frond_expression_corpus.txt locks it.
 *
 * Three things this must never do, each of which was a real bug in one of the
 * four engines:
 *
 * 1. Never emit a non-finite literal. Python wrote a bare `Infinity`, PHP
 *    returned false, Ruby fell back to inspect output -- none of them parse.
 *    Node was the one that already got this right. Reported as tina4-php#184 by
 *    justin-k-bruce.
 * 2. Never emit nothing, and never emit something that still parses and means
 *    something else. "var ROWS = ;" is at least a loud SyntaxError.
 * 3. Never HTML-escape it. Entity-encoding JSON produces {&quot;a&quot;:1}, a
 *    SyntaxError inside <script>, which is the filter's whole point. Escape only
 *    the dangerous characters, as JSON \uXXXX escapes: the result stays valid
 *    JSON AND valid JavaScript, </script> cannot terminate the block, and it is
 *    safe inside a single-quoted attribute. This is what Jinja2's tojson does,
 *    and it is why the result is a SafeString.
 *
 * U+2028 and U+2029 join that escape set. Both are legal inside a JSON string and
 * both were illegal inside a JavaScript string literal before ES2019.
 */
function jsonSafe(value: unknown): SafeString {
  return new SafeString(jsonText(value).replace(JSON_UNSAFE_RE, (c) => JSON_UNSAFE_MAP[c]));
}

/**
 * Produce a human-readable, debugger-friendly inspection of any value.
 *
 * Equivalent to PHP's var_dump, Python's repr, and Ruby's inspect. Unlike
 * JSON.stringify (the previous implementation) this handles:
 *   - Circular references (marked as [Circular])
 *   - BigInt (shown as `123n`)
 *   - undefined, Symbol, and function values (shown inline, not dropped)
 *   - Date, Map, Set, Error, RegExp (shown with their type and contents)
 *   - Class instances (shown with the class name prefix)
 *
 * Used by both the `|dump` filter and the `dump()` global function.
 * Output is a plain string; callers wrap it in <pre> and mark it safe so
 * the template engine doesn't double-escape.
 */
function inspectPrimitive(value: unknown): { handled: boolean; output: string } {
  if (value === null) return { handled: true, output: "null" };
  if (value === undefined) return { handled: true, output: "undefined" };
  if (typeof value === "string") return { handled: true, output: JSON.stringify(value) };
  if (typeof value === "number" || typeof value === "boolean") return { handled: true, output: String(value) };
  if (typeof value === "bigint") return { handled: true, output: `${value.toString()}n` };
  if (typeof value === "symbol") return { handled: true, output: value.toString() };
  if (typeof value === "function") return { handled: true, output: `[Function: ${value.name || "(anonymous)"}]` };
  return { handled: false, output: "" };
}

function inspectCollection(obj: object, seen: WeakSet<object>, depth: number): string | null {
  if (obj instanceof Map) {
    if (obj.size === 0) return "Map(0) {}";
    const entries = [...obj].map(([key, value]) => `${inspectValue(key, seen, depth + 1)} => ${inspectValue(value, seen, depth + 1)}`);
    return `Map(${obj.size}) { ${entries.join(", ")} }`;
  }
  if (obj instanceof Set) {
    if (obj.size === 0) return "Set(0) {}";
    return `Set(${obj.size}) { ${[...obj].map((value) => inspectValue(value, seen, depth + 1)).join(", ")} }`;
  }
  if (Array.isArray(obj)) {
    if (obj.length === 0) return "[]";
    return `[${obj.map((value) => inspectValue(value, seen, depth + 1)).join(", ")}]`;
  }
  return null;
}

function inspectObject(obj: object, seen: WeakSet<object>, depth: number): string {
  if (obj instanceof Date) return `Date(${obj.toISOString()})`;
  if (obj instanceof RegExp) return obj.toString();
  if (obj instanceof Error) return `${obj.constructor.name}(${JSON.stringify(obj.message)})`;
  const collection = inspectCollection(obj, seen, depth);
  if (collection !== null) return collection;
  const keys = Object.keys(obj);
  const className = obj.constructor && obj.constructor.name !== "Object" ? `${obj.constructor.name} ` : "";
  if (keys.length === 0) return `${className}{}`;
  const props = keys.map((key) => `${key}: ${inspectValue((obj as Record<string, unknown>)[key], seen, depth + 1)}`);
  return `${className}{ ${props.join(", ")} }`;
}

function inspectValue(value: unknown, seen: WeakSet<object> = new WeakSet(), depth = 0): string {
  const primitive = inspectPrimitive(value);
  if (primitive.handled) return primitive.output;
  const obj = value as object;
  if (seen.has(obj)) return "[Circular]";
  seen.add(obj);
  if (depth > 8) return "[...]";
  try {
    return inspectObject(obj, seen, depth);
  } finally {
    seen.delete(obj);
  }
}

/**
 * Render a value as a pre-formatted, HTML-escaped dump wrapped in <pre> tags.
 * Returns a SafeString so the template engine does not double-escape the
 * entities. Shared by the `|dump` filter and the `dump()` global function.
 *
 * Gated on TINA4_DEBUG=true. In production (TINA4_DEBUG unset or false)
 * dump output is suppressed entirely to avoid leaking internal state,
 * stack-traceable object shapes, or sensitive values into rendered HTML.
 */
function renderDump(value: unknown): SafeString {
  const debugMode = (process.env.TINA4_DEBUG ?? "").toLowerCase() === "true";
  if (!debugMode) {
    return new SafeString("");
  }
  const dumped = inspectValue(value);
  const escaped = dumped
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  return new SafeString(`<pre>${escaped}</pre>`);
}

type TokenType = "TEXT" | "VAR" | "BLOCK" | "COMMENT";
type Token = [TokenType, string];

type MacroDefinition = {
  name: string;
  params: Array<[string, string | null]>;
  bodyTokens: Token[];
};
type BlockHandlerResult = { next: number; output?: string };
type BlockHandler = (
  tokens: Token[],
  start: number,
  content: string,
  context: Record<string, unknown>,
) => BlockHandlerResult;

// ── Pre-compiled Regexes (module level) ────────────────────────

const NUMERIC_RE = /^-?\d+(\.\d+)?$/;
const METHOD_CALL_RE = /^(\w+)\s*\(([\s\S]*)?\)$/;
const FN_CALL_RE = /^([\w.]+)\s*\(([\s\S]*)?\)$/;
const IS_NOT_RE = /^(.+?)\s+is\s+not\s+(\w+)(.*)$/;
const IS_RE = /^(.+?)\s+is\s+(\w+)(.*)$/;
const NOT_IN_RE = /^(.+?)\s+not\s+in\s+(.+)$/;
const IN_RE = /^(.+?)\s+in\s+(.+)$/;
const DIVISIBLE_BY_RE = /\s*by\s*\(\s*(\d+)\s*\)/;
const FILTER_WITH_ARGS_RE = /^(\w+)\s*\(([\s\S]*)\)$/;
const FILTER_COMPARISON_RE = /^(\w+)\s*(!=|==|>=|<=|>|<)\s*(.+)$/;
const TITLE_WORD_RE = /\b\w/g;
const STRIP_TAGS_RE = /<[^>]+>/g;

// Strip tags to a fixed point: a single pass leaves a tag that only appears once
// the surrounding one is removed (`<<b>b>` -> `<b>`), which CodeQL flags as
// incomplete multi-character sanitization. Repeat until nothing more matches.
function stripTags(input: string): string {
  let s = input, prev: string;
  do { prev = s; s = s.replace(STRIP_TAGS_RE, ""); } while (s !== prev);
  return s;
}
const FAST_FILTERS: Record<string, (value: unknown) => unknown> = {
  upper: (value) => String(value).toUpperCase(),
  lower: (value) => String(value).toLowerCase(),
  trim: (value) => String(value).trim(),
  length: (value) => Array.isArray(value) ? value.length
    : typeof value === "string" ? value.length
    : typeof value === "object" && value !== null ? Object.keys(value).length : 0,
  capitalize: (value) => { const s = String(value); return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase(); },
  title: (value) => String(value).replace(TITLE_WORD_RE, c => c.toUpperCase()),
  string: (value) => String(value),
  int: (value) => value ? parseInt(String(value), 10) || 0 : 0,
  float: (value) => value ? parseFloat(String(value)) || 0.0 : 0.0,
  abs: (value) => typeof value === "number" ? Math.abs(value) : value,
  striptags: (value) => stripTags(String(value)),
  first: (value) => Array.isArray(value) ? value[0] ?? null : null,
  last: (value) => Array.isArray(value) ? value[value.length - 1] ?? null : null,
  keys: (value) => typeof value === "object" && value !== null && !Array.isArray(value) ? Object.keys(value) : [],
  values: (value) => typeof value === "object" && value !== null && !Array.isArray(value) ? Object.values(value) : [],
  json_encode: (value) => jsonSafe(value),
  dump: (value) => renderDump(value),
  nl2br: (value) => new SafeString(htmlEscape(String(value)).replace(/\n/g, "<br />\n")),
  unique: (value) => Array.isArray(value) ? [...new Set(value)] : value,
  sort: (value) => Array.isArray(value) ? [...value].sort() : value,
  reverse: (value) => Array.isArray(value) ? [...value].reverse() : String(value).split("").reverse().join(""),
  filter: (value) => Array.isArray(value) ? value.filter(Boolean) : value,
};
// printf-style conversions: %%, plus %[flags][width][.precision]type for the
// common types. Matches PHP sprintf / Python % / Ruby format so the `format`
// filter renders e.g. `{{ '%.2f' | format(n) }}` as "3.14" across all engines.
const FORMAT_RE = /%%|%([-+ 0]*)(\d+)?(?:\.(\d+))?([sdifFeEgGxXob])/g;
const THOUSANDS_RE = /\B(?=(\d{3})+(?!\d))/g;
// {% live "name" poll N | sse | ws "path" [src "url"] %}
const LIVE_RE = /^live\s+["']([^"']+)["']([\s\S]*)$/;
const LIVE_WS_RE = /ws\s+["']([^"']+)["']/;
const LIVE_SRC_RE = /src\s+["']([^"']+)["']/;
// The captured path is a single negated class ([^"']+), not .+?, for the same
// reason LIVE_RE above uses one: V8 backtracks a lazy dot catastrophically when
// the closing quote never arrives, so `{% extends "` + 100KB of junk would hang
// the render (js/polynomial-redos). A template path never carries a quote, so
// the class loses nothing and the match is linear.
const EXTENDS_RE = /\{%[-\s]*extends\s+["']([^"']+)["']\s*[-]?%\}/;
// Global-flag twin of EXTENDS_RE purely for counting every occurrence (a
// non-global RegExp's .exec()/.match() only ever reports the first match).
const EXTENDS_RE_GLOBAL = /\{%[-\s]*extends\s+["']([^"']+)["']\s*[-]?%\}/g;

/** Escape a value for a live-marker HTML attribute. Byte-identical order to
 * the Python master / PHP liveAttr / Ruby live_attr so the emitted marker
 * element matches across all four frameworks (& " < > — no apostrophe). */
function liveAttr(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// ── Caches (module level) ─────────────────────────────────────

/**
 * Cache for parsed filter chains: expr string -> [variable, filters].
 * Exported (like TEMPLATE_CACHE_MAX) so the ADR-0004 bound has something for
 * a test to inspect directly — module-level state has no instance to read
 * off, unlike `compiled`/`compiledStrings`/`fragmentCache`.
 */
export const filterChainCache = new Map<string, [string, [string, unknown[]][]]>();

/** Cache for parsed dotted/bracket paths: expr string -> [parts, fromBracket]. Exported for the same reason as filterChainCache. */
export const pathParseCache = new Map<string, [string[], boolean[]]>();

/**
 * Hard cap on the template caches — `compiled` and `compiledStrings`
 * (ADR-0004, parity with PHP/Python/Ruby TEMPLATE_CACHE_MAX).
 *
 * An entry here is a whole token list, so the cap sits well below what a
 * per-expression memo would justify. 256 is far above any real application's
 * template count, so a normal app never evicts. The cap exists for the
 * workload that genuinely grows without limit for the life of a worker:
 * `renderString` keys on md5(source), so an app that builds template strings
 * dynamically adds an entry per distinct string.
 */
export const TEMPLATE_CACHE_MAX = 256;

/**
 * Hard cap on every per-expression memo cache — `filterChainCache`,
 * `pathParseCache`, and `expressionFormCache` (ADR-0004, parity with PHP's MEMO_CACHE_MAX and the
 * Python master's `@lru_cache(maxsize=1024)` on the equivalent module-level
 * parsers). Deliberately higher than TEMPLATE_CACHE_MAX: one entry here is a
 * small parsed-path array, orders of magnitude smaller than a token list.
 *
 * Also reused for `fragmentCache` (the `{% cache %}` tag's runtime store):
 * TEMPLATE_CACHE_MAX, not this one — a rendered fragment is a whole HTML
 * string, the same order of magnitude as a compiled template.
 */
export const MEMO_CACHE_MAX = 1024;

/**
 * Keep a memo cache bounded. Call immediately before inserting a new entry.
 *
 * Eviction is insertion-ordered (oldest first), not true LRU: a `Map`
 * preserves insertion order, so dropping from the front is cheap, whereas
 * refreshing recency on every cache HIT would add writes to the hottest path
 * in a render and cost more than it saves. Half the cache is dropped at once
 * so the sweep amortises to O(1) per insert.
 *
 * Evicting can never change what a render produces: every read site treats a
 * miss as "recompute", so a swept entry is rebuilt on next use.
 */
function capCache(cache: Map<string, unknown>, maxEntries: number): void {
  if (cache.size < maxEntries) return;
  let drop = Math.floor(maxEntries / 2);
  for (const key of cache.keys()) {
    cache.delete(key);
    if (--drop <= 0) break;
  }
}

/**
 * Drop every TTL-expired entry from the `{% cache %}` fragment store:
 * key -> [html, expiresAtEpochMs].
 *
 * `capCache` bounds a cache by SIZE (insertion order, oldest first) but says
 * nothing about STALENESS: a key that expired and is never visited again
 * would otherwise sit in the Map, still counted against the cap, until
 * something else finally evicts it. An app keying fragments on a dynamic
 * value (a page id, a user id) can churn through many such keys, so
 * staleness has to be swept on its own schedule, not just bounded by count.
 *
 * Called on every `{% cache %}` render (cheap: bounded by TEMPLATE_CACHE_MAX
 * entries, so at most 256 comparisons) rather than only for the key being
 * read, so an unrelated key's expiry is cleaned up as a side effect of ANY
 * fragment-cache render, not just a future hit on that same key.
 */
function sweepExpiredCache(cache: Map<string, [string, number]>): void {
  const now = Date.now();
  for (const [key, [, expiresAt]] of cache) {
    if (expiresAt <= now) cache.delete(key);
  }
}

// ── Lexer ──────────────────────────────────────────────────────
//
// ReDoS note: this lexer is an INDEX-BASED forward scan, not a backtracking
// regex. The old `/( \{%…[\s\S]*?…%\} )|…/g` + `/\{%…raw…([\s\S]*?)…endraw…/g`
// pair ran O(n^2) on V8 for a crafted "many openers, no closer" input (a lazy
// body re-scanned from every opener), so an ~8 KB template value could hang the
// event loop for tens of seconds. `indexOf` never backtracks; the per-kind
// "no more closers" cache below keeps even the pathological case linear.

// Raw-block delimiters. These are BOUNDED (fixed keyword, no lazy body), so they
// cannot backtrack — the ReDoS lived only in the `[\s\S]*?` body, which is gone.
const RAW_OPEN_RE = /\{%-?\s*raw\s*-?%\}/g;
const RAW_CLOSE_RE = /\{%-?\s*endraw\s*-?%\}/g;

// Extract {% raw %}…{% endraw %} blocks, replacing each with a NUL-wrapped
// placeholder so its body is never tokenized. First opener → first endraw after
// it (matches the old non-greedy body). An opener with no endraw anywhere is left
// in place (it tokenizes as an ordinary {% raw %} BLOCK, exactly as before).
function extractRawBlocks(source: string): { source: string; rawBlocks: string[] } {
  const rawBlocks: string[] = [];
  let out = "";
  let pos = 0;
  RAW_OPEN_RE.lastIndex = 0;
  let om: RegExpExecArray | null;
  while ((om = RAW_OPEN_RE.exec(source)) !== null) {
    const openStart = om.index;
    const openEnd = RAW_OPEN_RE.lastIndex;
    RAW_CLOSE_RE.lastIndex = openEnd;
    const cm = RAW_CLOSE_RE.exec(source);
    if (cm === null) break; // no endraw after this opener → none after any later one
    const idx = rawBlocks.length;
    rawBlocks.push(source.slice(openEnd, cm.index));
    out += source.slice(pos, openStart) + `\x00RAW_${idx}\x00`;
    pos = RAW_CLOSE_RE.lastIndex;
    RAW_OPEN_RE.lastIndex = pos; // continue after the endraw
  }
  out += source.slice(pos);
  return { source: out, rawBlocks };
}

const TAG_KINDS: Record<string, { close: string; type: TokenType }> = {
  "%": { close: "%}", type: "BLOCK" },
  "{": { close: "}}", type: "VAR" },
  "#": { close: "#}", type: "COMMENT" },
};

function tokenize(rawSource: string): Token[] {
  // 1. Extract raw blocks and replace with placeholders
  const { source, rawBlocks } = extractRawBlocks(rawSource);

  // 2. Forward index scan — find each '{', classify it, jump to its close.
  const tokens: Token[] = [];
  const n = source.length;
  let pos = 0; // start of the current TEXT run
  let scan = 0; // where to look for the next '{'
  // Once a close delimiter has no occurrence beyond some point it never will
  // (indexOf is monotonic as `scan` only advances), so remember it and skip that
  // kind in O(1) instead of re-scanning to EOF for every dead opener.
  const exhausted: Record<string, boolean> = { "%}": false, "}}": false, "#}": false };

  while (scan < n) {
    const brace = source.indexOf("{", scan);
    if (brace === -1) break;
    const kind = TAG_KINDS[source[brace + 1]];
    if (!kind) {
      scan = brace + 1; // a '{' that starts no tag — part of TEXT
      continue;
    }
    if (exhausted[kind.close]) {
      scan = brace + 1; // no matching close remains — treat as TEXT, keep scanning
      continue;
    }
    const close = source.indexOf(kind.close, brace + 2);
    if (close === -1) {
      exhausted[kind.close] = true;
      scan = brace + 1;
      continue;
    }
    if (brace > pos) tokens.push(["TEXT", source.slice(pos, brace)]);
    tokens.push([kind.type, source.slice(brace, close + 2)]);
    pos = close + 2;
    scan = close + 2;
  }

  if (pos < n) tokens.push(["TEXT", source.slice(pos)]);

  // 3. Restore raw block placeholders as literal TEXT
  if (rawBlocks.length > 0) {
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i][0] === "TEXT" && tokens[i][1].includes("\x00RAW_")) {
        let value = tokens[i][1];
        for (let idx = 0; idx < rawBlocks.length; idx++) {
          value = value.replace(`\x00RAW_${idx}\x00`, rawBlocks[idx]);
        }
        tokens[i] = ["TEXT", value];
      }
    }
  }

  return tokens;
}

function stripTag(raw: string): [string, boolean, boolean] {
  let inner: string;
  if (raw.startsWith("{{")) {
    inner = raw.slice(2, -2);
  } else if (raw.startsWith("{%")) {
    inner = raw.slice(2, -2);
  } else {
    inner = raw.slice(2, -2);
  }

  let stripBefore = false;
  let stripAfter = false;

  if (inner.startsWith("-")) {
    stripBefore = true;
    inner = inner.slice(1);
  }
  if (inner.endsWith("-")) {
    stripAfter = true;
    inner = inner.slice(0, -1);
  }

  return [inner.trim(), stripBefore, stripAfter];
}

/**
 * Return this template's OWN `{% extends %}` parent name, or "".
 *
 * A template may extend at most one parent. Before 3.13.100 a SECOND
 * `{% extends %}` tag anywhere in the source was silently invisible: only
 * the first occurrence was ever matched, and the rest of the child's
 * non-block content -- including the second extends tag -- was already
 * discarded the same way ordinary non-block child content is discarded
 * during inheritance. That hid what is almost always a mistake (a
 * copy-paste, a bad merge) with zero signal. Throw clearly instead, the
 * same policy 3.13.89 applied to an unknown tag.
 */
function extendsTarget(source: string): string {
  const matches = source.match(EXTENDS_RE_GLOBAL);
  if (matches && matches.length > 1) {
    throw new Error(
      `Frond: template has ${matches.length} "{% extends %}" tags -- ` +
        "a template can extend only one parent",
    );
  }
  const match = source.match(EXTENDS_RE);
  return match ? match[1] : "";
}

// ── Expression Evaluator ───────────────────────────────────────

function parsePath(expr: string): [string[], boolean[]] {
  const cachedPath = pathParseCache.get(expr);
  if (cachedPath) return cachedPath;

  const parts: string[] = [];
  const fromBracket: boolean[] = [];
  let current = "";
  let depth = 0;
  let inQuote: string | null = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (inQuote) {
      current += ch;
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inQuote = ch; current += ch; continue; }
    if (ch === '(') { depth++; current += ch; continue; }
    if (ch === ')') { depth--; current += ch; continue; }
    if (ch === '.' && depth === 0) {
      if (current) { parts.push(current); fromBracket.push(false); }
      current = "";
      continue;
    }
    if (ch === '[' && depth === 0) {
      if (current) { parts.push(current); fromBracket.push(false); }
      current = "";
      const end = expr.indexOf(']', i + 1);
      if (end !== -1) {
        parts.push(expr.slice(i + 1, end));
        fromBracket.push(true);
        i = end;
      }
      continue;
    }
    current += ch;
  }
  if (current) { parts.push(current); fromBracket.push(false); }
  const parsed: [string[], boolean[]] = [parts, fromBracket];
  capCache(pathParseCache, MEMO_CACHE_MAX);
  pathParseCache.set(expr, parsed);
  return parsed;
}

function resolveMethodPart(value: unknown, part: string, context: Record<string, unknown>): { matched: boolean; value: unknown } {
  const methodMatch = part.match(METHOD_CALL_RE);
  if (!methodMatch || typeof value !== "object" || value === null) return { matched: false, value };
  const methodName = methodMatch[1];
  const rawArgs = methodMatch[2] || "";
  // F6/ADR-0077: never traverse a prototype/constructor/dunder key -- that is
  // the Function-constructor and prototype-pollution escape.
  if (unsafeKey(methodName) || !Object.prototype.hasOwnProperty.call(value, methodName)) {
    return { matched: false, value };
  }
  const fn = (value as Record<string, unknown>)[methodName];
  if (typeof fn !== "function") return { matched: false, value };
  const args = rawArgs.trim() ? splitArgs(rawArgs).map(a => evalExpr(a.trim(), context)) : [];
  return { matched: true, value: fn.apply(value, args) };
}

function resolvePathKey(part: string, isBracket: boolean, context: Record<string, unknown>): string | number {
  const isQuotedPart = (part.startsWith('"') && part.endsWith('"')) ||
                       (part.startsWith("'") && part.endsWith("'"));
  if (isQuotedPart) return part.slice(1, -1);
  const asNum = parseInt(part, 10);
  if (!isNaN(asNum) && String(asNum) === part) return asNum;
  if (isBracket) {
    const resolved = evalExpr(part, context);
    return resolved !== undefined ? String(resolved) : part;
  }
  return part;
}

function resolvePathPart(value: unknown, key: string | number): { found: boolean; value: unknown } {
  if (typeof value !== "object" || value === null) return { found: false, value: null };
  if (Array.isArray(value) && typeof key === "number") return { found: true, value: value[key] };
  // F6/ADR-0077: only own, non-dunder properties are reachable, so an
  // inherited prototype method (constructor, __proto__, ...) cannot be called.
  if (unsafeKey(key) || !Object.prototype.hasOwnProperty.call(value, key)) return { found: false, value: null };
  const member = (value as Record<string, unknown>)[key as string];
  return { found: true, value: typeof member === "function" ? member.call(value) : member };
}

function resolveLiteral(expr: string, context: Record<string, unknown>): { handled: boolean; value: unknown } {
  if ((expr.startsWith('"') && expr.endsWith('"')) || (expr.startsWith("'") && expr.endsWith("'"))) {
    return { handled: true, value: expr.slice(1, -1) };
  }
  if (NUMERIC_RE.test(expr)) return { handled: true, value: expr.includes(".") ? parseFloat(expr) : parseInt(expr, 10) };
  if (expr === "true") return { handled: true, value: true };
  if (expr === "false") return { handled: true, value: false };
  if (expr === "null" || expr === "none" || expr === "None") return { handled: true, value: null };
  if (expr.startsWith("[") && expr.endsWith("]")) {
    const inner = expr.slice(1, -1).trim();
    return { handled: true, value: inner === "" ? [] : splitArgs(inner).map(item => evalExpr(item.trim(), context)) };
  }
  return { handled: false, value: undefined };
}

function resolvePathSegment(
  value: unknown,
  part: string,
  isBracket: boolean,
  context: Record<string, unknown>,
): { found: boolean; value: unknown } {
  if (value === null || value === undefined) return { found: false, value: null };
  const method = resolveMethodPart(value, part, context);
  if (part.match(METHOD_CALL_RE)) return method.matched ? { found: true, value: method.value } : { found: false, value: null };
  const isQuotedPart = (part.startsWith('"') && part.endsWith('"')) || (part.startsWith("'") && part.endsWith("'"));
  if (isBracket && part.includes(":") && !isQuotedPart) {
    const [rawStart, rawEnd] = part.split(":", 2);
    const start = rawStart.trim() ? parseInt(String(evalExpr(rawStart.trim(), context)), 10) : undefined;
    const end = rawEnd.trim() ? parseInt(String(evalExpr(rawEnd.trim(), context)), 10) : undefined;
    if (Array.isArray(value)) return { found: true, value: value.slice(start ?? 0, end) };
    if (typeof value === "string") return { found: true, value: value.slice(start ?? 0, end) };
    return { found: false, value: null };
  }
  return resolvePathPart(value, resolvePathKey(part, isBracket, context));
}

function resolveVar(expr: string, context: Record<string, unknown>): unknown {
  expr = expr.trim();
  const literal = resolveLiteral(expr, context);
  if (literal.handled) return literal.value;

  const [parts, fromBracket] = parsePath(expr);
  let value: unknown = context;
  for (let pi = 0; pi < parts.length; pi++) {
    const result = resolvePathSegment(value, parts[pi], fromBracket[pi], context);
    if (!result.found) return null;
    value = result.value;
  }
  return value;
}

function findOutsideQuotes(expr: string, needle: string): number {
  // Fast path. This is the hottest function in a render: profiling the Python
  // twin showed 415,200 calls and 53% of render time for one 20-row loop
  // template, and the overwhelming majority return -1 because the needle simply
  // is not in the expression. includes() is a native scan, so bailing here skips
  // the whole JS character loop. Exact, not a heuristic: a needle absent from
  // the string cannot be present outside quotes either.
  if (!expr.includes(needle)) return -1;

  let inQuote: string | null = null;
  let depth = 0;
  let bracketDepth = 0;
  let i = 0;
  // Hoisted out of the loop condition -- both lengths were recomputed on every
  // single iteration.
  const needleLen = needle.length;
  const lastStart = expr.length - needleLen;
  while (i <= lastStart) {
    const ch = expr[i];
    if ((ch === '"' || ch === "'") && depth === 0 && bracketDepth === 0) {
      if (inQuote === null) {
        inQuote = ch;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      i++;
      continue;
    }
    if (inQuote) { i++; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth--;
    // startsWith(needle, i) rather than slice(i, i + needleLen) === needle: the
    // slice allocated a throwaway string at every character position.
    if (depth === 0 && bracketDepth === 0 && expr.startsWith(needle, i)) {
      return i;
    }
    i++;
  }
  return -1;
}

function splitOutsideQuotes(expr: string, sep: string): string[] {
  // Fast path, same reasoning as findOutsideQuotes: no separator anywhere means
  // no split, and includes() is a native scan versus a JS character loop.
  if (!expr.includes(sep)) return [expr];

  const parts: string[] = [];
  let currentStart = 0;
  let inQuote: string | null = null;
  let depth = 0;
  let bracketDepth = 0;
  let i = 0;
  // Hoisted out of the loop condition -- recomputed every iteration before.
  const sepLen = sep.length;
  const lastStart = expr.length - sepLen;
  while (i <= lastStart) {
    const ch = expr[i];
    if ((ch === '"' || ch === "'") && depth === 0 && bracketDepth === 0) {
      if (inQuote === null) {
        inQuote = ch;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      i++;
      continue;
    }
    if (inQuote) { i++; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth--;
    // startsWith avoids allocating a throwaway slice at every position.
    if (depth === 0 && bracketDepth === 0 && expr.startsWith(sep, i)) {
      parts.push(expr.slice(currentStart, i));
      i += sepLen;
      currentStart = i;
      continue;
    }
    i++;
  }
  parts.push(expr.slice(currentStart));
  return parts;
}

const EXPR_NOT_MATCHED = Symbol("frond-expression-not-matched");

type ExprResult = unknown | typeof EXPR_NOT_MATCHED;

function parenthesizedInner(expr: string): string | null {
  if (expr.length < 2 || expr[0] !== "(" || !expr.endsWith(")")) return null;
  let depth = 0;
  for (let index = 0; index < expr.length; index++) {
    if (expr[index] === "(") depth++;
    else if (expr[index] === ")") depth--;
    if (depth === 0 && index < expr.length - 1) return null;
  }
  return expr.slice(1, -1);
}

function evalPrimary(expr: string, context: Record<string, unknown>): ExprResult {
  const quote = expr[0];
  if (expr.length >= 2 && (quote === '"' || quote === "'") &&
      expr.endsWith(quote) && !expr.slice(1, -1).includes(quote)) {
    return expr.slice(1, -1);
  }
  const inner = parenthesizedInner(expr);
  if (inner !== null) return evalExpr(inner, context);
  return EXPR_NOT_MATCHED;
}

function evalTernaryExpression(expr: string, context: Record<string, unknown>): ExprResult {
  const ternaryIdx = findTernary(expr);
  if (ternaryIdx === -1) return EXPR_NOT_MATCHED;
  const rest = expr.slice(ternaryIdx + 1);
  const colonIdx = findColon(rest);
  if (colonIdx === -1) return EXPR_NOT_MATCHED;
  const condition = evalExpr(expr.slice(0, ternaryIdx).trim(), context);
  const branch = condition ? rest.slice(0, colonIdx) : rest.slice(colonIdx + 1);
  return evalExpr(branch.trim(), context);
}

function evalInlineIfExpression(expr: string, context: Record<string, unknown>): ExprResult {
  const ifIdx = findOutsideQuotes(expr, " if ");
  if (ifIdx < 0) return EXPR_NOT_MATCHED;
  const elseIdx = findOutsideQuotes(expr, " else ");
  if (elseIdx < 0 || elseIdx <= ifIdx) return EXPR_NOT_MATCHED;
  const condition = evalExpr(expr.slice(ifIdx + 4, elseIdx).trim(), context);
  const branch = condition ? expr.slice(0, ifIdx) : expr.slice(elseIdx + 6);
  return evalExpr(branch.trim(), context);
}

function evalCoalesceExpression(expr: string, context: Record<string, unknown>): ExprResult {
  const qqIdx = findOutsideQuotes(expr, "??");
  if (qqIdx === -1) return EXPR_NOT_MATCHED;
  const value = evalExpr(expr.slice(0, qqIdx).trim(), context);
  return value === null || value === undefined
    ? evalExpr(expr.slice(qqIdx + 2).trim(), context)
    : value;
}

function evalConditional(expr: string, context: Record<string, unknown>): ExprResult {
  for (const evaluator of [evalTernaryExpression, evalInlineIfExpression, evalCoalesceExpression]) {
    const result = evaluator(expr, context);
    if (result !== EXPR_NOT_MATCHED) return result;
  }
  return EXPR_NOT_MATCHED;
}

function evalConcatOrComparison(expr: string, context: Record<string, unknown>): ExprResult {
  if (findOutsideQuotes(expr, "~") >= 0) {
    const parts = splitOutsideQuotes(expr, "~");
    if (parts.length > 1) {
      return parts.map(p => {
        const v = evalExpr(p.trim(), context);
        return v === null || v === undefined ? "" : String(v);
      }).join("");
    }
  }
  if (expr.startsWith("not ")) {
    return evalComparison(expr, context);
  }
  for (const op of [" not in ", " in ", " is not ", " is ", "!=", "==", ">=", "<=", ">", "<", " and ", " or ", " not "]) {
    if (findOutsideQuotes(expr, op) >= 0) {
      return evalComparison(expr, context);
    }
  }
  return EXPR_NOT_MATCHED;
}

const ARITHMETIC_OPERATIONS: Record<string, (left: number, right: number) => number> = {
  "+": (left, right) => left + right,
  "-": (left, right) => left - right,
  "*": (left, right) => left * right,
  "//": (left, right) => right !== 0 ? Math.floor(left / right) : 0,
  "/": (left, right) => right !== 0 ? left / right : 0,
  "%": (left, right) => right !== 0 ? left % right : 0,
  "**": (left, right) => left ** right,
};

/** Arithmetic precedence levels, loosest first. `**` is right-associative; the rest are left-associative. */
const ARITHMETIC_LEVELS: string[][] = [["+", "-"], ["*", "//", "/", "%"], ["**"]];

/** Every position in expr outside quotes and brackets. */
function topLevelPositions(expr: string): number[] {
  const positions: number[] = [];
  let inQuote: string | null = null;
  let depth = 0;
  for (let pos = 0; pos < expr.length; pos++) {
    const ch = expr[pos];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if ("([{".includes(ch)) {
      depth++;
    } else if (")]}".includes(ch)) {
      depth--;
    } else if (depth === 0) {
      positions.push(pos);
    }
  }
  return positions;
}

/** True when the text before pos ends in an operand, so an operator there is binary; the `-` in `n * -1` or `-7` is a sign. */
function followsOperand(expr: string, pos: number): boolean {
  return /[\w)\]'"]$/.test(expr.slice(0, pos).trimEnd());
}

/** [position, operator] for every binary arithmetic operator outside quotes and brackets (`**` and `//` are two characters). */
function topLevelArithmeticOperators(expr: string): [number, string][] {
  const operators: [number, string][] = [];
  let skipUntil = -1;
  for (const pos of topLevelPositions(expr)) {
    if (pos < skipUntil || !"+-*/%".includes(expr[pos])) continue;
    const pair = expr.slice(pos, pos + 2);
    const op = pair === "**" || pair === "//" ? pair : expr[pos];
    skipUntil = pos + op.length;
    if (followsOperand(expr, pos)) operators.push([pos, op]);
  }
  return operators;
}

/**
 * Pick the operator that binds loosest, so it is evaluated last. Within a
 * left-associative level the RIGHTMOST operator is the split point
 * (`10 - 2 - 3` is `(10 - 2) - 3`); `**` splits at the leftmost.
 */
function splitArithmetic(expr: string): [number, string] | null {
  const operators = topLevelArithmeticOperators(expr);
  for (const level of ARITHMETIC_LEVELS) {
    const matches = operators.filter(([, op]) => level.includes(op));
    if (matches.length > 0) return level[0] === "**" ? matches[0] : matches[matches.length - 1];
  }
  return null;
}

function evalArithmeticExpression(expr: string, context: Record<string, unknown>): ExprResult {
  const split = splitArithmetic(expr);
  if (!split) return EXPR_NOT_MATCHED;
  const [pos, op] = split;
  const lVal = evalExpr(expr.slice(0, pos).trim(), context);
  const rVal = evalExpr(expr.slice(pos + op.length).trim(), context);
  let lNum = lVal != null ? Number(lVal) : 0;
  let rNum = rVal != null ? Number(rVal) : 0;
  if (isNaN(lNum)) lNum = 0;
  if (isNaN(rNum)) rNum = 0;
  return ARITHMETIC_OPERATIONS[op](lNum, rNum);
}

/**
 * Integers from start to end inclusive, counting down when start is greater
 * than end. Backs both range() and `a..b`; [] for a bound that is not a
 * number or a zero step.
 */
export function frondRange(start: unknown, end: unknown, step: unknown = 1): number[] {
  const numeric = (value: unknown) => typeof value === "number" || (typeof value === "string" && NUMERIC_RE.test(value));
  if (!numeric(start) || !numeric(end) || !numeric(step)) return [];
  const first = Math.trunc(Number(start));
  const last = Math.trunc(Number(end));
  const stride = Math.abs(Math.trunc(Number(step)));
  if (stride === 0) return [];
  const values: number[] = [];
  if (first <= last) for (let value = first; value <= last; value += stride) values.push(value);
  else for (let value = first; value >= last; value -= stride) values.push(value);
  return values;
}

/**
 * Position of a top-level `..` (not part of `...`), or -1. A pipe after the
 * range (`1..4|join(",")`) applies to the whole range, so it is left to the
 * filter step.
 */
function findRangeOperator(expr: string): number {
  let pos = findOutsideQuotes(expr, "..");
  while (pos >= 0) {
    const partOfEllipsis = expr.startsWith("...", pos) || (pos > 0 && expr[pos - 1] === ".");
    if (pos > 0 && !partOfEllipsis) return findOutsideQuotes(expr.slice(pos + 2), "|") >= 0 ? -1 : pos;
    const next = findOutsideQuotes(expr.slice(pos + 2), "..");
    pos = next >= 0 ? pos + 2 + next : -1;
  }
  return -1;
}

function evalRangeExpression(expr: string, context: Record<string, unknown>): ExprResult {
  const pos = findRangeOperator(expr);
  if (pos < 0) return EXPR_NOT_MATCHED;
  return frondRange(evalExpr(expr.slice(0, pos).trim(), context), evalExpr(expr.slice(pos + 2).trim(), context));
}

/** Offset of the bracket closing the one that opens expr, skipping quotes; -1 when unbalanced. */
function closingBracketIndex(expr: string): number {
  let depth = 0;
  let inQuote: string | null = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if ("([{".includes(ch)) {
      depth++;
    } else if (")]}".includes(ch) && --depth === 0) {
      return i;
    }
  }
  return -1;
}

const BARE_KEY_RE = /^[A-Za-z_]\w*$/;

/** A bare map key is a string, as in Twig; a quoted key is its text; a parenthesised key is evaluated: `{(name): 1}`. */
function mapLiteralKey(rawKey: string, context: Record<string, unknown>): string {
  const quoted = rawKey.length >= 2 && (rawKey[0] === '"' || rawKey[0] === "'") && rawKey.endsWith(rawKey[0]);
  if (quoted) return rawKey.slice(1, -1);
  return BARE_KEY_RE.test(rawKey) ? rawKey : String(evalExpr(rawKey, context));
}

function evalMapLiteral(inner: string, context: Record<string, unknown>): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  for (const pair of inner === "" ? [] : splitArgs(inner)) {
    const colon = findOutsideQuotes(pair, ":");
    if (colon > 0) map[mapLiteralKey(pair.slice(0, colon).trim(), context)] = evalExpr(pair.slice(colon + 1).trim(), context);
  }
  return map;
}

/**
 * A whole `[...]` or `{...}` literal is one value, so operators inside its
 * members (`{a: "x" ~ name}`) never split it.
 */
function evalCollectionLiteral(expr: string, context: Record<string, unknown>): ExprResult {
  if ((expr[0] !== "[" && expr[0] !== "{") || closingBracketIndex(expr) !== expr.length - 1) return EXPR_NOT_MATCHED;
  const inner = expr.slice(1, -1).trim();
  if (expr[0] === "{") return evalMapLiteral(inner, context);
  return inner === "" ? [] : splitArgs(inner).map(item => evalExpr(item.trim(), context));
}

function evalFilterExpression(expr: string, context: Record<string, unknown>): ExprResult {
  if (findOutsideQuotes(expr, "|") >= 0) {
    const [baseExpr, filters] = parseFilterChain(expr);
    if (filters.length > 0) {
      const baseValue = evalExpr(baseExpr, context);
      const applier = (context as {
        __frond_apply_filters__?: (
          value: unknown,
          filters: [string, unknown[]][],
          context: Record<string, unknown>,
        ) => unknown;
      }).__frond_apply_filters__;
      if (applier) {
        return applier(baseValue, filters, context);
      }
      // No Frond instance in context (evalExpr used stand-alone) — apply the
      // built-in filters directly so common cases still resolve.
      let value = baseValue;
      for (const [fname, rawArgs] of filters) {
        if (fname === "raw" || fname === "safe") continue;
        const args = rawArgs.map((a) => (a instanceof VarRef ? evalExpr(a.name, context) : a));
        const fn = BUILTIN_FILTERS[fname];
        if (fn) value = fn(value, ...args);
      }
      return value;
    }
  }
  return EXPR_NOT_MATCHED;
}

function evaluateCallArgs(rawArgs: string, context: Record<string, unknown>): unknown[] {
  return rawArgs.trim() ? splitArgs(rawArgs).map(arg => evalExpr(arg.trim(), context)) : [];
}

function evalDottedFunction(name: string, rawArgs: string, context: Record<string, unknown>): ExprResult {
  const lastDot = name.lastIndexOf(".");
  const owner = resolveVar(name.slice(0, lastDot), context);
  const member = name.slice(lastDot + 1);
  // F6/ADR-0077: never call through a prototype/constructor/dunder key or an
  // inherited method -- that is the Function-constructor and prototype escape.
  if (!owner || typeof owner !== "object" || unsafeKey(member) ||
      !Object.prototype.hasOwnProperty.call(owner, member)) {
    return EXPR_NOT_MATCHED;
  }
  const method = (owner as Record<string, unknown>)[member];
  return typeof method === "function"
    ? method.apply(owner, evaluateCallArgs(rawArgs, context))
    : EXPR_NOT_MATCHED;
}

function evalFunctionExpression(expr: string, context: Record<string, unknown>): ExprResult {
  const match = expr.match(FN_CALL_RE);
  if (!match) return EXPR_NOT_MATCHED;
  const name = match[1];
  const rawArgs = match[2] || "";
  if (name.includes(".")) return evalDottedFunction(name, rawArgs, context);
  const fn = context[name] ?? resolveVar(name, context);
  if (typeof fn === "function") return fn(...evaluateCallArgs(rawArgs, context));
  return EXPR_NOT_MATCHED;
}

const EXPR_EVALUATORS = [
  evalCollectionLiteral,
  evalPrimary,
  evalConditional,
  evalConcatOrComparison,
  evalRangeExpression,
  evalArithmeticExpression,
  evalFilterExpression,
  evalFunctionExpression,
] as const;
/** Cached expression dispatcher branch; exported only for cache-bound verification. */
export const expressionFormCache = new Map<string, number>();

function evalExpr(expr: string, context: Record<string, unknown>): unknown {
  expr = expr.trim();
  const cachedForm = expressionFormCache.get(expr);
  if (cachedForm !== undefined) {
    if (cachedForm === -1) return resolveVar(expr, context);
    const result = EXPR_EVALUATORS[cachedForm](expr, context);
    return result === EXPR_NOT_MATCHED ? resolveVar(expr, context) : result;
  }
  for (let index = 0; index < EXPR_EVALUATORS.length; index++) {
    const result = EXPR_EVALUATORS[index](expr, context);
    if (result !== EXPR_NOT_MATCHED) {
      capCache(expressionFormCache, MEMO_CACHE_MAX);
      expressionFormCache.set(expr, index);
      return result;
    }
  }
  capCache(expressionFormCache, MEMO_CACHE_MAX);
  expressionFormCache.set(expr, FN_CALL_RE.test(expr) ? EXPR_EVALUATORS.length - 1 : -1);
  return resolveVar(expr, context);
}

function findTernary(expr: string): number {
  let depth = 0;
  let inQuote: string | null = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inQuote = ch; continue; }
    if (ch === "(") { depth++; continue; }
    if (ch === ")") { depth--; continue; }
    if (ch === "?" && depth === 0 && expr[i + 1] !== "?") {
      return i;
    }
  }
  return -1;
}

function findColon(expr: string): number {
  let depth = 0;
  let inQuote: string | null = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inQuote = ch; continue; }
    if (ch === "(") { depth++; continue; }
    if (ch === ")") { depth--; continue; }
    if (ch === ":" && depth === 0) {
      return i;
    }
  }
  return -1;
}

function splitOnTilde(expr: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuote: string | null = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (inQuote) {
      current += ch;
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inQuote = ch; current += ch; continue; }
    if (ch === "~") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts;
}

function evalComparison(
  expr: string,
  context: Record<string, unknown>,
  evalFn?: (expr: string, context: Record<string, unknown>) => unknown,
): boolean {
  const ev = evalFn ?? evalExpr;
  expr = expr.trim();

  // Handle 'not' prefix
  if (expr.startsWith("not ")) {
    return !evalComparison(expr.slice(4), context, evalFn);
  }

  // 'or' (lowest precedence)
  const orParts = splitOnKeyword(expr, " or ");
  if (orParts.length > 1) {
    return orParts.some(p => evalComparison(p, context, evalFn));
  }

  // 'and'
  const andParts = splitOnKeyword(expr, " and ");
  if (andParts.length > 1) {
    return andParts.every(p => evalComparison(p, context, evalFn));
  }

  // 'is not' test
  let m = expr.match(IS_NOT_RE);
  if (m) {
    return !evalTest(m[1].trim(), m[2], m[3].trim(), context, evalFn);
  }

  // 'is' test
  m = expr.match(IS_RE);
  if (m) {
    return evalTest(m[1].trim(), m[2], m[3].trim(), context, evalFn);
  }

  // 'not in'
  m = expr.match(NOT_IN_RE);
  if (m) {
    const val = ev(m[1].trim(), context);
    const collection = ev(m[2].trim(), context);
    if (Array.isArray(collection)) return !collection.includes(val);
    if (typeof collection === "string") return !collection.includes(val as string);
    return true;
  }

  // 'in'
  m = expr.match(IN_RE);
  if (m) {
    const val = ev(m[1].trim(), context);
    const collection = ev(m[2].trim(), context);
    if (Array.isArray(collection)) return collection.includes(val);
    if (typeof collection === "string") return collection.includes(val as string);
    return false;
  }

  // Binary operators
  const ops: [string, (a: unknown, b: unknown) => boolean][] = [
    ["!=", (a, b) => a !== b],
    ["==", (a, b) => a == b], // intentional loose equality to match Python
    [">=", (a, b) => (a as number) >= (b as number)],
    ["<=", (a, b) => (a as number) <= (b as number)],
    [">", (a, b) => (a as number) > (b as number)],
    ["<", (a, b) => (a as number) < (b as number)],
  ];

  for (const [op, fn] of ops) {
    const opIdx = expr.indexOf(op);
    if (opIdx !== -1) {
      const left = expr.slice(0, opIdx).trim();
      const right = expr.slice(opIdx + op.length).trim();
      const l = ev(left, context);
      const r = ev(right, context);
      try {
        return fn(l, r);
      } catch {
        return false;
      }
    }
  }

  // Fall through to simple eval
  const val = ev(expr, context);
  return val !== null && val !== undefined && val !== false && val !== 0 && val !== "";
}

function splitOnKeyword(expr: string, keyword: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuote: string | null = null;
  let depth = 0;
  let i = 0;

  while (i < expr.length) {
    const ch = expr[i];
    if (inQuote) {
      current += ch;
      if (ch === inQuote) inQuote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      current += ch;
      i++;
      continue;
    }
    if (ch === "(") { depth++; current += ch; i++; continue; }
    if (ch === ")") { depth--; current += ch; i++; continue; }

    if (depth === 0 && expr.slice(i, i + keyword.length) === keyword) {
      parts.push(current);
      current = "";
      i += keyword.length;
      continue;
    }
    current += ch;
    i++;
  }
  if (current) parts.push(current);
  return parts;
}

function evalTest(
  valueExpr: string,
  testName: string,
  args: string,
  context: Record<string, unknown>,
  evalFn?: (expr: string, context: Record<string, unknown>) => unknown,
): boolean {
  const ev = evalFn ?? evalExpr;
  const val = ev(valueExpr, context);

  // Check custom tests first
  const customTests = (context as { __frond_tests__?: Record<string, TestFn> }).__frond_tests__;
  if (customTests && customTests[testName]) {
    return customTests[testName](val);
  }

  const tests: Record<string, (v: unknown) => boolean> = {
    defined: (v) => v !== null && v !== undefined,
    empty: (v) => !v || (Array.isArray(v) && v.length === 0) || (typeof v === "object" && v !== null && Object.keys(v).length === 0),
    null: (v) => v === null || v === undefined,
    none: (v) => v === null || v === undefined,
    even: (v) => typeof v === "number" && Number.isInteger(v) && v % 2 === 0,
    odd: (v) => typeof v === "number" && Number.isInteger(v) && v % 2 !== 0,
    iterable: (v) => Array.isArray(v) || (typeof v === "object" && v !== null),
    string: (v) => typeof v === "string",
    number: (v) => typeof v === "number",
    boolean: (v) => typeof v === "boolean",
  };

  // 'divisible by(n)'
  if (testName === "divisible") {
    const dm = args.match(DIVISIBLE_BY_RE);
    if (dm) {
      const n = parseInt(dm[1], 10);
      return typeof val === "number" && Number.isInteger(val) && val % n === 0;
    }
    return false;
  }

  if (testName in tests) {
    return tests[testName](val);
  }

  return false;
}

// ── Filters ────────────────────────────────────────────────────

/**
 * Split `"first.groupSummary"` into `["first", "groupSummary"]` so a
 * filter segment followed by property access — `{{ x | first.name }}`
 * — can apply the filter then traverse the path on the result. Returns
 * `[fname, ""]` when no structural `.` is present.
 *
 * The split point sits outside parens/brackets/braces and quotes so
 * filter args like `round(1.5)` or `date("Y.m.d")` don't false-trigger.
 * Parity with tina4-python and tina4-php.
 */
function splitFilterNameAndPath(fname: string): [string, string] {
  let depth = 0;
  let inQ: string | null = null;
  for (let i = 0; i < fname.length; i++) {
    const ch = fname[i];
    if (inQ !== null) {
      if (ch === inQ && (i === 0 || fname[i - 1] !== "\\")) inQ = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inQ = ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") { depth++; continue; }
    if (ch === ")" || ch === "]" || ch === "}") { depth--; continue; }
    if (ch === "." && depth === 0) {
      return [fname.slice(0, i), fname.slice(i + 1)];
    }
  }
  return [fname, ""];
}

function parseFilterChain(expr: string): [string, [string, unknown[]][]] {
  // Check cache first
  const cached = filterChainCache.get(expr);
  if (cached) return cached;

  // Split on | but not inside strings or parentheses
  const parts: string[] = [];
  let current = "";
  let inQuote: string | null = null;
  let depth = 0;

  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (inQuote) {
      current += ch;
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") { depth++; current += ch; continue; }
    if (ch === ")") { depth--; current += ch; continue; }
    if (ch === "|" && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) parts.push(current);

  const variable = parts[0].trim();
  const filters: [string, unknown[]][] = [];

  for (let i = 1; i < parts.length; i++) {
    const f = parts[i].trim();
    const fm = f.match(FILTER_WITH_ARGS_RE);
    if (fm) {
      const name = fm[1];
      const rawArgs = fm[2].trim();
      const args = rawArgs ? parseArgs(rawArgs) : [];
      filters.push([name, args]);
    } else {
      filters.push([f.trim(), []]);
    }
  }

  const result: [string, [string, unknown[]][]] = [variable, filters];
  capCache(filterChainCache, MEMO_CACHE_MAX);
  filterChainCache.set(expr, result);
  return result;
}

/**
 * An UNQUOTED bareword filter argument — a variable reference (or dotted/bracket
 * path), not a literal. Resolved against the render context at apply-time so
 * `{{ '%.2f' | format(price) }}` binds `price` to its value. Quoted literals
 * (`default('fb')`) stay plain strings and are never resolved.
 */
class VarRef {
  constructor(public name: string) {}
}

/** Coerce an unquoted arg token to a typed value, or a VarRef if it's a name. */
function coerceArg(t: string): unknown {
  if (/^-?\d+$/.test(t)) return parseInt(t, 10);
  if (/^-?\d*\.\d+$/.test(t)) return parseFloat(t);
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null" || t === "none" || t === "nil") return null;
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try { return JSON.parse(t); } catch { /* not JSON — fall through */ }
  }
  return new VarRef(t); // bareword / path → resolve at apply-time
}

function parseArgs(raw: string): unknown[] {
  const args: unknown[] = [];
  let current = "";
  let inQuote: string | null = null;
  let wasQuoted = false;
  let depth = 0;

  const flush = (): void => {
    if (wasQuoted) args.push(current);
    else { const t = current.trim(); if (t !== "") args.push(coerceArg(t)); }
    current = "";
    wasQuoted = false;
  };

  for (const ch of raw) {
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      wasQuoted = true;
      // Discard any whitespace accumulated before the opening quote
      if (current.trim() === "") current = "";
      continue;
    }
    if (ch === "(") { depth++; current += ch; continue; }
    if (ch === ")") { depth--; current += ch; continue; }
    if (ch === "," && depth === 0) { flush(); continue; }
    current += ch;
  }
  flush();

  return args;
}

function splitArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let inQuote: string | null = null;
  let depth = 0;

  for (const ch of raw) {
    if (inQuote) {
      current += ch;
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      current += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") { depth++; current += ch; continue; }
    if (ch === ")" || ch === "]" || ch === "}") { depth--; current += ch; continue; }
    if (ch === "," && depth === 0) {
      args.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) args.push(current.trim());
  return args;
}

function htmlEscape(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

/**
 * The framework's ONE canonical HTML escaper (the five-character table `& < > " '`,
 * byte-identical across all four Tina4 frameworks). Exported so a component such as
 * Crud.toCrud never carries its own copy of the escape table (ADR-0094).
 */
export function escapeHtml(value: unknown): string {
  return htmlEscape(String(value));
}

// -- Escape strategies (ADR-0077) -------------------------------------------
// Shared by js_escape and e(strategy); byte-identical to the Python master.
// Twig-compatible. Iterates code points so astral characters emit a surrogate
// pair for the js strategy.
const JS_SAFE_RE = /[A-Za-z0-9,._]/;
function jsEscape(value: unknown): string {
  let out = "";
  for (const ch of String(value)) {
    if (JS_SAFE_RE.test(ch) && ch.length === 1) {
      out += ch;
      continue;
    }
    let code = ch.codePointAt(0)!;
    if (code < 0x80) {
      out += "\\x" + code.toString(16).toUpperCase().padStart(2, "0");
    } else if (code <= 0xffff) {
      out += "\\u" + code.toString(16).toUpperCase().padStart(4, "0");
    } else {
      code -= 0x10000;
      out += "\\u" + (0xd800 + (code >> 10)).toString(16).toUpperCase().padStart(4, "0");
      out += "\\u" + (0xdc00 + (code & 0x3ff)).toString(16).toUpperCase().padStart(4, "0");
    }
  }
  return out;
}

function cssEscape(value: unknown): string {
  let out = "";
  for (const ch of String(value)) {
    out += /[A-Za-z0-9]/.test(ch)
      ? ch
      : "\\" + ch.codePointAt(0)!.toString(16).toUpperCase().padStart(6, "0") + " ";
  }
  return out;
}

function htmlAttrEscape(value: unknown): string {
  let out = "";
  for (const ch of String(value)) {
    out += /[A-Za-z0-9,.\-_]/.test(ch)
      ? ch
      : "&#x" + ch.codePointAt(0)!.toString(16).toUpperCase().padStart(2, "0") + ";";
  }
  return out;
}

function urlEscape(value: unknown): string {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

// Dispatch e(strategy)/escape(strategy). Unknown strategy throws so a typo can
// never silently pass the value through unescaped.
function escapeStrategy(value: unknown, strategy: string = "html"): SafeString {
  const s = String(strategy).trim().replace(/^['"]|['"]$/g, "");
  switch (s) {
    case "":
    case "html":
      return new SafeString(htmlEscape(String(value)));
    case "js":
      return new SafeString(jsEscape(value));
    case "url":
      return new SafeString(urlEscape(value));
    case "css":
      return new SafeString(cssEscape(value));
    case "html_attr":
    case "attr":
      return new SafeString(htmlAttrEscape(value));
    default:
      throw new Error(`Unknown escape strategy: ${strategy}`);
  }
}

// Confine a client-supplied media type to type/subtype (F3/ADR-0077).
const MEDIA_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;
function sanitiseMediaType(type: string): string {
  const t = String(type).trim();
  return MEDIA_TYPE_RE.test(t) ? t : "application/octet-stream";
}

// Property keys that must never be traversed/invoked through {{ obj.x }} —
// prototype pollution and the Function constructor RCE (F6/ADR-0077).
const SANDBOX_EXPR_KEYWORDS = new Set([
  "true","false","none","null","nil","and","or","not","in","is","loop",
  "if","else","empty","starts","ends","with","matches",
]);
const SANDBOX_IDENT_RE = /(?<![.\w'"])([A-Za-z_][A-Za-z0-9_]*)/g;
const SANDBOX_STRING_RE = /'[^']*'|"[^"]*"/g;
const UNSAFE_KEYS = new Set([
  "constructor", "__proto__", "prototype", "__defineGetter__",
  "__defineSetter__", "__lookupGetter__", "__lookupSetter__",
  "__defineProperty__", "valueOf",
]);
function unsafeKey(key: string | number): boolean {
  return UNSAFE_KEYS.has(String(key));
}

// A value whose rendered string form must be auto-escaped: an array/object
// (not a SafeString). Strings, numbers, booleans and null are handled by the
// caller's own branches. (F4/ADR-0077)
function isEscapableStructured(value: unknown): boolean {
  return value !== null && typeof value === "object" && !(value instanceof SafeString);
}
function toOutputString(value: unknown): string {
  return String(value);
}

/**
 * Per-render table of rendered block bodies, keyed by placeholder. The
 * placeholder carries a fresh random nonce, so neither template text nor data
 * can name an entry.
 */
interface SpliceTable {
  nonce: string;
  re: RegExp;
  /** The block's rendered output, and its own template source. */
  out: Map<string, { output: string; source: string }>;
}

/** `{{ parent() }}` / `{{ super() }}` on its own, and any use of either in a tag. */
const PARENT_CALL = /\{\{-?\s*(?:parent|super)\(\s*\)\s*-?\}\}/g;
const PARENT_USE = /(?<![\w.])(?:parent|super)\s*\(/;

/** Text with every placeholder replaced by its block's template source. */
function withBlockSources(text: string, table: SpliceTable): string {
  return text.replace(table.re, (key) => table.out.get(key)!.source);
}

/**
 * The template source of a token list. A TEXT token holding a tag opener came out
 * of `{% raw %}`, so it goes back into one: joined as it stands, its text would
 * become template code when the source is tokenized again.
 */
function tokenSource(tokens: Token[]): string {
  return tokens
    .map(([ttype, val]) => (ttype === "TEXT" && /\{[{%#]/.test(val) ? `{% raw %}${val}{% endraw %}` : val))
    .join("");
}

/** Whether a live region is open after this tag. */
function insideLive(rawTag: string, open: boolean): boolean {
  const tag = stripTag(rawTag)[0].split(/\s+/)[0];
  return tag === "live" || (open && tag !== "endlive");
}

/** The tokens of a live region's text, its blocks as template source. */
function liveTokens(text: string, table: SpliceTable): Token[] {
  const tokens = text
    .split(new RegExp(`(${table.re.source})`))
    .flatMap((part): Token[] => {
      const block = table.out.get(part);
      return block ? tokenize(block.source) : [["TEXT", part]];
    })
    .filter(([ttype, val]) => ttype !== "TEXT" || val !== "");
  if (tokens.some(([ttype, val]) => (ttype === "VAR" || ttype === "BLOCK") && PARENT_USE.test(val))) {
    throw new FrondSyntaxError(
      "in a block inside a {% live %} region, use parent() / super() on its own, as {{ parent() }}",
    );
  }
  return tokens;
}

function newSpliceTable(): SpliceTable {
  const nonce = randomBytes(8).toString("hex");
  return { nonce, re: new RegExp(`\x00FROND_BLOCK_${nonce}_\\d+\x00`, "g"), out: new Map() };
}

/**
 * Thrown when a Frond template is malformed and cannot be rendered safely
 * (ADR-0104) — an unclosed `{% block %}` or a cut-short `{% endblock %` whose
 * closing `%}` is missing, or a `{% block %}` whose rendered output would land
 * inside a `{{ }}` / `{% %}` tag of the layout.
 * Failing loud surfaces the real cause to a developer
 * (or an AI agent) instead of a page served 200 with its body quietly dropped.
 */
export class FrondSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrondSyntaxError";
  }
}

const PHP_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
// getDay(): 0 == Sunday .. 6 == Saturday
const PHP_DAYS = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

/**
 * Format a Date with Twig/PHP date() letters (English names) — ADR-0103.
 *
 * Letters are mapped character by character; a backslash escapes the next
 * character, and any unmapped character is emitted literally (PHP's rule).
 * English month/day names are hardcoded so the output matches every other Tina4
 * framework regardless of the host locale.
 */
function phpDate(dt: Date, fmt: string): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = dt.getHours();
  const h12 = hours % 12 || 12;
  const dow = dt.getDay();            // 0 == Sunday .. 6 == Saturday
  const iso = dow === 0 ? 7 : dow;    // ISO day of week: 1 == Monday .. 7 == Sunday
  let out = "";
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i];
    if (c === "\\" && i + 1 < fmt.length) {
      out += fmt[i + 1];
      i++;
      continue;
    }
    switch (c) {
      case "Y": out += String(dt.getFullYear()); break;
      case "y": out += pad(dt.getFullYear() % 100); break;
      case "m": out += pad(dt.getMonth() + 1); break;
      case "n": out += String(dt.getMonth() + 1); break;
      case "d": out += pad(dt.getDate()); break;
      case "j": out += String(dt.getDate()); break;
      case "H": out += pad(hours); break;
      case "G": out += String(hours); break;
      case "h": out += pad(h12); break;
      case "g": out += String(h12); break;
      case "i": out += pad(dt.getMinutes()); break;
      case "s": out += pad(dt.getSeconds()); break;
      case "A": out += hours < 12 ? "AM" : "PM"; break;
      case "a": out += hours < 12 ? "am" : "pm"; break;
      case "D": out += PHP_DAYS[dow].slice(0, 3); break;
      case "l": out += PHP_DAYS[dow]; break;
      case "M": out += PHP_MONTHS[dt.getMonth()].slice(0, 3); break;
      case "F": out += PHP_MONTHS[dt.getMonth()]; break;
      case "N": out += String(iso); break;
      case "w": out += String(dow); break;
      default: out += c;
    }
  }
  return out;
}

function dateFilter(value: unknown, fmt: string): string {
  let dt: Date;
  if (value instanceof Date) {
    dt = value;
  } else if (typeof value === "string") {
    dt = new Date(value);
    if (isNaN(dt.getTime())) return String(value);
  } else if (typeof value === "number") {
    dt = new Date(value);
  } else {
    return String(value);
  }

  // A strftime-style format (any with %) stays strftime — back-compatible;
  // any other format is treated as Twig/PHP date() letters (ADR-0103).
  if (!fmt.includes("%")) return phpDate(dt, fmt);

  // Python strftime format to manual conversion
  return fmt
    .replace(/%Y/g, String(dt.getFullYear()))
    .replace(/%m/g, String(dt.getMonth() + 1).padStart(2, "0"))
    .replace(/%d/g, String(dt.getDate()).padStart(2, "0"))
    .replace(/%H/g, String(dt.getHours()).padStart(2, "0"))
    .replace(/%M/g, String(dt.getMinutes()).padStart(2, "0"))
    .replace(/%S/g, String(dt.getSeconds()).padStart(2, "0"))
    .replace(/%I/g, String(dt.getHours() % 12 || 12).padStart(2, "0"))
    .replace(/%p/g, dt.getHours() >= 12 ? "PM" : "AM")
    .replace(/%B/g, dt.toLocaleString("en-US", { month: "long" }))
    .replace(/%b/g, dt.toLocaleString("en-US", { month: "short" }))
    .replace(/%A/g, dt.toLocaleString("en-US", { weekday: "long" }))
    .replace(/%a/g, dt.toLocaleString("en-US", { weekday: "short" }));
}

function wordwrap(text: string, width: number): string {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current && current.length + 1 + word.length > width) {
      lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) lines.push(current);
  return lines.join("\n");
}

function numberFormat(
  value: unknown,
  decimals: number,
  decimalPoint = ".",
  thousandsSep = ",",
): string {
  const num = parseFloat(String(value));
  const fixed = num.toFixed(decimals);
  const [intPart, decPart] = fixed.split(".");
  const formatted = intPart.replace(THOUSANDS_RE, thousandsSep);
  return decPart ? `${formatted}${decimalPoint}${decPart}` : formatted;
}

function formatInteger(type: string, arg: unknown): string {
  const integer = Math.trunc(Number(arg) || 0);
  if (type === "d" || type === "i") return String(integer);
  if (type === "x") return integer.toString(16);
  if (type === "X") return integer.toString(16).toUpperCase();
  if (type === "o") return integer.toString(8);
  return integer.toString(2);
}

function formatDecimal(type: string, precision: number | undefined, arg: unknown): string {
  const places = precision !== undefined ? precision : 6;
  if (type === "f" || type === "F") return Number(arg).toFixed(places);
  if (type === "e" || type === "E") {
    const out = Number(arg).toExponential(places);
    return type === "E" ? out.toUpperCase() : out;
  }
  return String(Number(arg));
}

function formatValue(type: string, precision: number | undefined, arg: unknown): string {
  if (type === "s") return String(arg ?? "");
  if ("dixXob".includes(type)) return formatInteger(type, arg);
  if ("fFeEgG".includes(type)) return formatDecimal(type, precision, arg);
  return String(arg ?? "");
}

function padFormattedValue(value: string, flags: string | undefined, width: string | undefined): string {
  if (!width) return value;
  const targetWidth = parseInt(width, 10);
  if (value.length >= targetWidth) return value;
  const padFlags = flags || "";
  return padFlags.includes("-")
    ? value.padEnd(targetWidth, " ")
    : value.padStart(targetWidth, padFlags.includes("0") ? "0" : " ");
}

function formatMatch(
  match: string,
  flags: string | undefined,
  width: string | undefined,
  prec: string | undefined,
  type: string,
  arg: unknown,
): string {
  if (match === "%%") return "%";
  const precision = prec !== undefined ? parseInt(prec, 10) : undefined;
  return padFormattedValue(formatValue(type, precision, arg), flags, width);
}

const BUILTIN_FILTERS: Record<string, FilterFn> = {
  upper: (v) => String(v).toUpperCase(),
  lower: (v) => String(v).toLowerCase(),
  capitalize: (v) => { const s = String(v); return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase(); },
  title: (v) => String(v).replace(TITLE_WORD_RE, c => c.toUpperCase()),
  trim: (v) => String(v).trim(),
  ltrim: (v) => String(v).trimStart(),
  rtrim: (v) => String(v).trimEnd(),
  length: (v) => {
    if (Array.isArray(v)) return v.length;
    if (typeof v === "string") return v.length;
    if (typeof v === "object" && v !== null) return Object.keys(v).length;
    return 0;
  },
  reverse: (v) => Array.isArray(v) ? [...v].reverse() : String(v).split("").reverse().join(""),
  sort: (v) => Array.isArray(v) ? [...v].sort() : v,
  shuffle: (v) => {
    if (!Array.isArray(v)) return v;
    const arr = [...v];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  },
  first: (v) => Array.isArray(v) ? v[0] ?? null : null,
  last: (v) => Array.isArray(v) ? v[v.length - 1] ?? null : null,
  join: (v, sep) => Array.isArray(v) ? v.map(String).join(sep !== undefined ? String(sep) : ", ") : String(v),
  split: (v, sep) => String(v).split(sep !== undefined ? String(sep) : " "),
  replace: (v: unknown, from?: unknown, to?: unknown) => {
    const s = String(v);
    if (from !== undefined && typeof from === 'object' && from !== null && !Array.isArray(from)) {
      let result = s;
      for (const [old, newVal] of Object.entries(from as Record<string, unknown>)) {
        result = result.split(old).join(String(newVal));
      }
      return result;
    }
    if (from !== undefined && to !== undefined) {
      return s.split(String(from)).join(String(to));
    }
    return s;
  },
  default: (v, fallback) => (v !== null && v !== undefined && v !== "") ? v : (fallback !== undefined ? fallback : ""),
  raw: (v) => v,
  safe: (v) => v,
  escape: (v, ...a) => escapeStrategy(v, (a[0] as string) ?? "html"),
  e: (v, ...a) => escapeStrategy(v, (a[0] as string) ?? "html"),
  striptags: (v) => stripTags(String(v)),
  nl2br: (v) => new SafeString(htmlEscape(String(v)).replace(/\n/g, "<br />\n")),
  abs: (v) => typeof v === "number" ? Math.abs(v) : v,
  round: (v, decimals) => {
    const d = decimals !== undefined ? parseInt(String(decimals), 10) : 0;
    return parseFloat(parseFloat(String(v)).toFixed(d));
  },
  int: (v) => v ? parseInt(String(v), 10) || 0 : 0,
  float: (v) => v ? parseFloat(String(v)) || 0.0 : 0.0,
  string: (v) => String(v),
  json_encode: (v) => jsonSafe(v),
  json_decode: (v) => typeof v === "string" ? JSON.parse(v) : v,
  keys: (v) => (typeof v === "object" && v !== null && !Array.isArray(v)) ? Object.keys(v) : [],
  values: (v) => (typeof v === "object" && v !== null && !Array.isArray(v)) ? Object.values(v) : [],
  merge: (v, other) => {
    if (typeof v === "object" && v !== null && !Array.isArray(v) && typeof other === "object" && other !== null) {
      return { ...(v as Record<string, unknown>), ...(other as Record<string, unknown>) };
    }
    return v;
  },
  slice: (v, start, end) => {
    if (Array.isArray(v) || typeof v === "string") {
      return v.slice(
        start !== undefined ? parseInt(String(start), 10) : 0,
        end !== undefined ? parseInt(String(end), 10) : undefined,
      );
    }
    return v;
  },
  batch: (v, size) => {
    if (!Array.isArray(v) || size === undefined) return [v];
    const s = parseInt(String(size), 10);
    const result: unknown[][] = [];
    for (let i = 0; i < v.length; i += s) {
      result.push(v.slice(i, i + s));
    }
    return result;
  },
  unique: (v) => {
    if (!Array.isArray(v)) return v;
    return [...new Set(v)];
  },
  map: (v, key) => {
    if (!Array.isArray(v) || key === undefined) return v;
    return v.map(item => {
      if (typeof item === "object" && item !== null) {
        return (item as Record<string, unknown>)[String(key)] ?? null;
      }
      return null;
    });
  },
  filter: (v) => Array.isArray(v) ? v.filter(Boolean) : v,
  column: (v, key) => {
    if (!Array.isArray(v) || key === undefined) return v;
    return v.map(row => {
      if (typeof row === "object" && row !== null) {
        return (row as Record<string, unknown>)[String(key)] ?? null;
      }
      return null;
    });
  },
  // Twig signature: number_format(decimals=0, decimalPoint='.', thousandsSep=',').
  // 1-arg (or no-arg) calls keep the original output; args 2/3 enable localized
  // formats like `1.234,50`. (#170)
  number_format: (v, decimals, decimalPoint, thousandsSep) => numberFormat(
    v,
    decimals !== undefined ? parseInt(String(decimals), 10) : 0,
    decimalPoint !== undefined ? String(decimalPoint) : ".",
    thousandsSep !== undefined ? String(thousandsSep) : ",",
  ),
  date: (v, fmt) => dateFilter(v, fmt !== undefined ? String(fmt) : "%Y-%m-%d"),
  truncate: (v, length) => {
    const s = String(v);
    if (length !== undefined && s.length > parseInt(String(length), 10)) {
      return s.slice(0, parseInt(String(length), 10)) + "...";
    }
    return s;
  },
  wordwrap: (v, width) => wordwrap(String(v), width !== undefined ? parseInt(String(width), 10) : 75),
  slug: (v) => String(v).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
  md5: (v) => createHash("md5").update(String(v)).digest("hex"),
  sha256: (v) => createHash("sha256").update(String(v)).digest("hex"),
  base64_encode: (v) => Buffer.isBuffer(v) ? v.toString("base64") : Buffer.from(String(v)).toString("base64"),
  base64encode: (v) => Buffer.isBuffer(v) ? v.toString("base64") : Buffer.from(String(v)).toString("base64"),
  base64_decode: (v) => Buffer.from(String(v), "base64").toString("utf-8"),
  base64decode: (v) => Buffer.from(String(v), "base64").toString("utf-8"),
  data_uri: (v) => {
    if (v && typeof v === "object" && "content" in v) {
      const ct = sanitiseMediaType(String((v as any).type ?? "application/octet-stream"));
      const raw = Buffer.isBuffer((v as any).content) ? (v as any).content : Buffer.from(String((v as any).content));
      return new SafeString(`data:${ct};base64,${raw.toString("base64")}`);
    }
    return String(v);
  },
  url_encode: (v) => encodeURIComponent(String(v)),
  format: (v, ...args) => {
    let idx = 0;
    return String(v).replace(FORMAT_RE, (m, flags, width, prec, type) => formatMatch(m, flags, width, prec, type, args[idx++]));
  },
  dump: (v) => JSON.stringify(v),
  formToken: (v?: unknown) => _generateFormToken(v != null ? String(v) : ""),
  form_token: (v?: unknown) => _generateFormToken(v != null ? String(v) : ""),
  formTokenValue: (v?: unknown) => _generateFormTokenValue(v != null ? String(v) : ""),
  form_token_value: (v?: unknown) => _generateFormTokenValue(v != null ? String(v) : ""),
  // Same serializer as json_encode -- the three names are one behaviour. The
  // old indent argument is gone: PHP cannot honour an arbitrary indent
  // (JSON_PRETTY_PRINT is fixed at four spaces), so honouring it here alone
  // broke byte-parity for the one filter whose whole job is a wire format.
  tojson: (v) => jsonSafe(v),
  to_json: (v) => jsonSafe(v),
  js_escape: (v) => new SafeString(jsEscape(v)),
};

// ── Form Token ────────────────────────────────────────────────

function _b64url(data: Buffer): string {
  return data.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/={1,2}$/, "");
}

/**
 * Generate a JWT form token and return a hidden input element.
 *
 * @param descriptor - Optional string to enrich the token payload.
 *   - Empty: payload is {"type":"form"}
 *   - "admin_panel": payload is {"type":"form","context":"admin_panel"}
 *   - "checkout|order_123": payload is {"type":"form","context":"checkout","ref":"order_123"}
 *
 * @returns `<input type="hidden" name="formToken" value="TOKEN">`
 */
/**
 * Module-level session ID holder — set by the server before rendering
 * templates so that form_token() can bind tokens to the current session.
 */
let _formTokenSessionId: string = "";

/**
 * Set the session ID used by formToken() / form_token() for CSRF session binding.
 */
export function setFormTokenSessionId(sessionId: string): void {
  _formTokenSessionId = sessionId || "";
}

// Form-token session provider. Core registers its request-scoped session id
// source here, for the same reason as the CSP nonce provider below. Default
// returns "" for standalone Frond use.
let _formTokenSessionProvider: () => string = () => "";

/**
 * Register the function that gives form_token() the current request's session
 * id, so each token is bound to the session that rendered it (CSRF).
 */
export function setFormTokenSessionProvider(fn: () => string): void {
  _formTokenSessionProvider = fn;
}

// Form-token CSRF cookie provider (ADR-0119). Core registers the function that,
// during a request, gives a visitor with no session the csrf_cookie claim: the
// keyed hash of the signed tina4_csrf cookie the response will carry. Default
// returns "" (no request), so standalone Frond use is unchanged.
let _formTokenCookieProvider: (secret: string) => string = () => "";

/**
 * Register the function that binds an anonymous visitor's form token to the
 * signed CSRF cookie instead of a stored session (ADR-0119).
 */
export function setFormTokenCookieProvider(fn: (secret: string) => string): void {
  _formTokenCookieProvider = fn;
}

// CSP nonce provider (ADR-0088). Frond never imports @tina4/core (that would be
// circular — core depends on frond), so core injects the per-response nonce
// source through this setter. Default returns "" for standalone Frond use.
let _cspNonceProvider: () => string = () => "";

/**
 * Register the function that backs the `{{ csp_nonce() }}` template global.
 * @tina4/core calls this once with its request-scoped nonce source so every
 * Frond instance (framework templates AND the app's) resolves the same nonce
 * the Content-Security-Policy header names.
 */
export function setCspNonceProvider(fn: () => string): void {
  _cspNonceProvider = fn;
}

/**
 * Form-token lifetime in MINUTES, by the same rule core auth's
 * tokenLifetimeMinutes() uses (Frond does not import core): TINA4_TOKEN_EXPIRES_IN,
 * else TINA4_TOKEN_LIMIT, else 60. A value that is not a positive whole number
 * falls back to 60 (core auth reports it), so a typo can never mint form tokens
 * that are already expired.
 */
function _formTokenLifetimeMinutes(): number {
  for (const name of ["TINA4_TOKEN_EXPIRES_IN", "TINA4_TOKEN_LIMIT"]) {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") continue;
    const value = raw.trim();
    return /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : 60;
  }
  return 60;
}

function _buildFormTokenJwt(descriptor: string = ""): string {
  // Fail-closed, IDENTICAL to the validator (auth.ts validToken:
  // `secret ?? process.env.TINA4_SECRET ?? ""`). With TINA4_SECRET unset the
  // signing secret resolves to BLANK — there is NO built-in default. Signing
  // with the retired public 'tina4-default-secret' made the generator disagree
  // with the fail-closed validator: a legitimately-rendered token was rejected
  // AND a ''-forged token was accepted (CSRF-NODE-SECRET-SPLIT, feature 37).
  // The generator and the validator MUST resolve the same secret.
  const secret = process.env.TINA4_SECRET ?? "";
  // Same rule as core auth (ADR-0079 s2): never sign with a blank or short key,
  // which would make every form token reproducible by anyone.
  const secretBytes = Buffer.byteLength(secret, "utf8");
  if (secretBytes < 32) {
    throw new Error(
      `Auth: TINA4_SECRET ${secretBytes === 0 ? "is not set" : `is ${secretBytes} bytes`}; an HMAC JWT secret must be at least 32 bytes. ` +
      "Generate one with `openssl rand -hex 32` and set TINA4_SECRET in your environment or .env.",
    );
  }
  const ttlMinutes = _formTokenLifetimeMinutes();

  const header = { alg: "HS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = { type: "form", nonce: randomBytes(8).toString("hex"), iat: now, exp: now + ttlMinutes * 60 };

  if (descriptor) {
    if (descriptor.includes("|")) {
      const [ctx, ref] = descriptor.split("|", 2);
      payload.context = ctx;
      payload.ref = ref;
    } else {
      payload.context = descriptor;
    }
  }

  // Bind the token (CSRF-DEC-02, ADR-0119): to the visitor's session when it
  // has one; otherwise, during a request, to the signed tina4_csrf cookie, so an
  // anonymous form page stores no session; outside a request, to the legacy
  // module-level id when one was set.
  const sessionId = _formTokenSessionProvider();
  if (sessionId) {
    payload.session_id = sessionId;
  } else {
    const cookieBinding = _formTokenCookieProvider(secret);
    if (cookieBinding) {
      payload.csrf_cookie = cookieBinding;
    } else if (_formTokenSessionId) {
      payload.session_id = _formTokenSessionId;
    }
  }

  const h = _b64url(Buffer.from(JSON.stringify(header)));
  const p = _b64url(Buffer.from(JSON.stringify(payload)));
  const sigInput = `${h}.${p}`;
  const sig = _b64url(createHmac("sha256", secret).update(sigInput).digest());

  return `${h}.${p}.${sig}`;
}

function _generateFormToken(descriptor: string = ""): SafeString {
  const token = _buildFormTokenJwt(descriptor);
  const escaped = token.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return new SafeString(`<input type="hidden" name="formToken" value="${escaped}">`);
}

/**
 * Generate a JWT form token and return just the raw JWT string (no HTML wrapper).
 */
function _generateFormTokenValue(descriptor: string = ""): SafeString {
  return new SafeString(_buildFormTokenJwt(descriptor));
}

// ── Frond Engine ───────────────────────────────────────────────

export class Frond {
  // ── Class-level registries ──────────────────────────────────
  // Persist globals, filters, and tests across hot-reloads and at
  // app-startup before any instance exists. When app.ts calls
  // ``Frond.addFilter("money", fn)`` once, the class remembers it
  // and every future ``new Frond()`` inherits it automatically.
  // Mirrors Python's _class_globals / _class_filters / _class_tests.
  private static classFilters: Map<string, FilterFn> = new Map();
  // Globals are read LIVE at render time (not copied at construction), so a
  // Frond.addGlobal() made after an engine exists still reaches it. A plain
  // object rather than a Map so render() can spread it in one step.
  private static classGlobals: Record<string, unknown> = {};
  private static classTests: Map<string, TestFn> = new Map();
  // Bumped on every class-level filter/test change, so an engine knows when
  // to rebuild its merged filter/test maps (see syncRegistries).
  private static classRegistryVersion = 0;

  // ── Live-block registries (server-rendered {% live %} regions) ──
  // A {% live %} block registers three things when its page first renders:
  //   liveFragments[name] -> the raw body source, re-rendered on every
  //                          refresh by GET /__frond/live/<name> or pushLive
  //   liveSources[name]   -> an optional data provider (liveSource) that
  //                          re-runs with the LIVE request each refresh, so
  //                          auth re-applies (IDOR guard)
  //   liveWsPaths[name]   -> the ws path a `ws "path"` block declared, the
  //                          pushLive broadcast target
  // Static so they persist across requests in the long-lived server. Mirrors
  // the Python master's class-level dicts and PHP/Ruby static registries.
  private static liveFragments: Map<string, string> = new Map();
  private static liveSources: Map<string, LiveProvider> = new Map();
  private static liveWsPaths: Map<string, string> = new Map();
  // Best-effort WebSocket broadcaster wired by @tina4/core at boot (frond is a
  // zero-dep leaf package and cannot import core). pushLive calls it if set.
  private static liveBroadcaster: LiveBroadcaster | null = null;

  /**
   * Register a custom filter at the class level — available to every
   * instance, existing ones included: an engine merges the class filters
   * again at its next render (ADR-0107). Callable as ``Frond.addFilter()``
   * (static) or ``frond.addFilter()`` (instance). See instance method
   * below for the dual-call semantics.
   */
  static addFilter(name: string, fn: FilterFn): void {
    Frond.classFilters.set(name, fn);
    Frond.classRegistryVersion++;
  }

  /**
   * Register a global variable available in all templates of every
   * instance, existing ones included: class globals are read at render time
   * (ADR-0106). Callable as ``Frond.addGlobal()`` (static) or
   * ``frond.addGlobal()`` (instance).
   */
  static addGlobal(name: string, value: unknown): void {
    Frond.classGlobals[name] = value;
  }

  /** True when a class-level global with this name is registered. */
  static hasGlobal(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(Frond.classGlobals, name);
  }

  /**
   * Register a custom test (``{% if x is positive %}``) at the class
   * level. Callable as ``Frond.addTest()`` (static) or
   * ``frond.addTest()`` (instance).
   */
  static addTest(name: string, fn: TestFn): void {
    Frond.classTests.set(name, fn);
    Frond.classRegistryVersion++;
  }

  /**
   * Clear the class-level globals/filters/tests registries.
   * Useful in test fixtures to prevent leaking state between tests.
   * Does NOT affect built-in filters or globals — only user-registered
   * ones via Frond.addFilter / addGlobal / addTest.
   */
  static clearRegistry(): void {
    Frond.classFilters.clear();
    Frond.classGlobals = {};
    Frond.classTests.clear();
    Frond.classRegistryVersion++;
    Frond.liveFragments.clear();
    Frond.liveSources.clear();
    Frond.liveWsPaths.clear();
  }

  private templateDir: string;
  /** Effective filters: built-in < class < instance (see syncRegistries). */
  private filters: Record<string, FilterFn> = {};
  /** Filters / tests registered on THIS instance only (ADR-0052). */
  private localFilters: Record<string, FilterFn> = {};
  private localTests: Record<string, TestFn> = {};
  /** The class-registry version `filters` / `tests` were last merged at. */
  private registryVersion = -1;
  /** Globals registered on THIS instance only (ADR-0052). */
  private globals: Record<string, unknown>;
  /** Built-in globals (formToken, range, dump, csp_nonce, ...). */
  private builtinGlobals: Record<string, unknown>;
  private tests: Record<string, TestFn>;
  private _sandbox: boolean;
  private _allowedFilters: Set<string> | null;
  private _allowedTags: Set<string> | null;
  private _allowedVars: Set<string> | null;
  private fragmentCache: Map<string, [string, number]>;
  private _autoEscape: boolean;
  private readonly blockHandlers: Record<string, BlockHandler>;
  /**
   * Token pre-compilation cache for file templates.
   *
   * `cachedAt` is captured so the TINA4_TEMPLATE_CACHE_TTL env var can
   * force re-compilation after N seconds even in production. TTL of 0
   * means "no time-based invalidation" — entries live forever.
   */
  private compiled = new Map<string, { tokens: Token[]; mtime: number; cachedAt: number }>();
  /** Token pre-compilation cache for string templates */
  private compiledStrings = new Map<string, { tokens: Token[]; cachedAt: number }>();

  /**
   * Bound reference to `applyFilters`, stashed into the render context as
   * `__frond_apply_filters__` so the module-level `evalExpr` can resolve a
   * filter pipe using THIS instance's registered filters. Bound once. (#171)
   */
  private readonly _applyFiltersBound = this.applyFilters.bind(this);

  getTemplateDir(): string { return this.templateDir; }

  constructor(templateDir: string = "src/templates") {
    this.templateDir = resolve(templateDir);
    this.globals = {};
    this.builtinGlobals = {};
    this.tests = {};
    this.syncRegistries(); // builds this.filters / this.tests
    this._sandbox = false;
    this._allowedFilters = null;
    this._allowedTags = null;
    this._allowedVars = null;
    this.fragmentCache = new Map();
    this._autoEscape = true;
    this.blockHandlers = {
      if: (tokens, start, _content, context) => {
        const [output, next] = this.handleIf(tokens, start, context);
        return { output, next };
      },
      for: (tokens, start, _content, context) => {
        const [output, next] = this.handleFor(tokens, start, context);
        return { output, next };
      },
      set: (tokens, start, content, context) => {
        if (!content.includes("=")) return { next: this.handleSetBlock(tokens, start, context) };
        this.handleSet(content, context);
        return { next: start + 1 };
      },
      include: (_tokens, start, content, context) => ({ output: this.handleInclude(content, context), next: start + 1 }),
      macro: (tokens, start, _content, context) => ({ next: this.handleMacro(tokens, start, context) }),
      import: (_tokens, start, content, context) => {
        this.handleImportAs(content, context);
        return { next: start + 1 };
      },
      from: (_tokens, start, content, context) => {
        this.handleFromImport(content, context);
        return { next: start + 1 };
      },
      cache: (tokens, start, _content, context) => {
        const [output, next] = this.handleCache(tokens, start, context);
        return { output, next };
      },
      live: (tokens, start, _content, context) => {
        const [output, next] = this.handleLive(tokens, start, context);
        return { output, next };
      },
      spaceless: (tokens, start, _content, context) => {
        const [output, next] = this.handleSpaceless(tokens, start, context);
        return { output, next };
      },
      autoescape: (tokens, start, _content, context) => {
        const [output, next] = this.handleAutoescape(tokens, start, context);
        return { output, next };
      },
    };

    // Built-in global functions
    this.builtinGlobals.formToken = (descriptor?: string) => _generateFormToken(descriptor || "");
    this.builtinGlobals.form_token = (descriptor?: string) => _generateFormToken(descriptor || "");
    this.builtinGlobals.formTokenValue = (descriptor?: string) => _generateFormTokenValue(descriptor || "");
    this.builtinGlobals.form_token_value = (descriptor?: string) => _generateFormTokenValue(descriptor || "");
    this.builtinGlobals.range = frondRange;

    // Debug helper: {{ dump(x) }} — gated on TINA4_DEBUG, see renderDump().
    // Available alongside the |dump filter so both styles work:
    //   {{ user|dump }}   and   {{ dump(user) }}
    this.builtinGlobals.dump = (value: unknown) => renderDump(value);

    // CSP nonce (ADR-0088): {{ csp_nonce() }} returns the current response's
    // nonce so a template can serve an inline <style>/<script> under the strict
    // default Content-Security-Policy — <style nonce="{{ csp_nonce() }}">. The
    // value matches the 'nonce-X' the security middleware puts in the CSP header.
    // Frond stays zero-dependency: @tina4/core injects the provider (it never
    // imports core); standalone Frond returns "".
    this.builtinGlobals.csp_nonce = () => _cspNonceProvider();

    // Class registrations are never copied in for good: withGlobals() reads
    // the class globals at render time and syncRegistries() re-merges the
    // class filters/tests whenever they change, so a Frond.addGlobal /
    // addFilter / addTest made after this engine exists still reaches it
    // (ADR-0106, ADR-0107).
  }

  /**
   * Rebuild the merged filter/test maps when the class registry changed.
   * Same layering as globals -- built-ins < class < this instance. Filter
   * lookup is on the hot path, so the merge is a plain object rebuilt only
   * when the class-registry version moves, never a per-lookup chain.
   */
  private syncRegistries(): void {
    if (this.registryVersion === Frond.classRegistryVersion) return;
    this.filters = { ...BUILTIN_FILTERS, ...Object.fromEntries(Frond.classFilters), ...this.localFilters };
    this.tests = { ...Object.fromEntries(Frond.classTests), ...this.localTests };
    this.registryVersion = Frond.classRegistryVersion;
  }

  sandbox(filters?: string[], tags?: string[], vars?: string[]): Frond {
    this._sandbox = true;
    this._allowedFilters = filters ? new Set(filters) : null;
    this._allowedTags = tags ? new Set(tags) : null;
    this._allowedVars = vars ? new Set(vars) : null;
    return this;
  }

  unsandbox(): Frond {
    this._sandbox = false;
    this._allowedFilters = null;
    this._allowedTags = null;
    this._allowedVars = null;
    return this;
  }

  /**
   * Register a custom filter on this instance only. Use the static method
   * for process-global registration. tina4: ADR-0052.
   */
  addFilter(name: string, fn: FilterFn): void {
    this.localFilters[name] = fn;
    this.filters[name] = fn;
  }

  /**
   * Register a global variable on this instance only.
   */
  addGlobal(name: string, value: unknown): void {
    this.globals[name] = value;
  }

  /**
   * Register a custom test on this instance only.
   */
  addTest(name: string, fn: TestFn): void {
    this.localTests[name] = fn;
    this.tests[name] = fn;
  }

  /**
   * Read the cache TTL in seconds. `TINA4_TEMPLATE_CACHE_TTL=0` (the
   * default) keeps the existing "cache forever in prod" behaviour — any
   * positive value invalidates compiled tokens after N seconds, useful
   * when running long-lived servers behind a slow file sync where mtime
   * isn't a reliable freshness signal.
   */
  private cacheTtlSeconds(): number {
    const raw = process.env.TINA4_TEMPLATE_CACHE_TTL;
    if (raw === undefined) return 0;
    const n = parseInt(raw, 10);
    return isNaN(n) || n < 0 ? 0 : n;
  }

  /**
   * Layer the globals under the render data: built-ins < class globals (read
   * live, so registration order never matters) < this instance's own globals
   * < the data passed to render(). Every render starts here, so this is also
   * where the filter/test maps catch up with any class registration made
   * since the last render.
   */
  private withGlobals(data?: Record<string, unknown>): Record<string, unknown> {
    this.syncRegistries();
    return { ...this.builtinGlobals, ...Frond.classGlobals, ...this.globals, ...(data || {}) };
  }

  render(template: string, data?: Record<string, unknown>): string {
    const context = this.withGlobals(data);
    const filePath = join(this.templateDir, template);

    if (!existsSync(filePath)) {
      throw new Error(`Template not found: ${filePath}`);
    }

    const debugMode = (process.env.TINA4_DEBUG || "").toLowerCase() === "true";
    const ttlMs = this.cacheTtlSeconds() * 1000;

    if (!debugMode) {
      // Production: use permanent cache (no filesystem checks)
      const cached = this.compiled.get(template);
      if (cached) {
        // TTL=0 means cache forever; any positive value invalidates the
        // compiled tokens after N seconds.
        if (ttlMs === 0 || (Date.now() - cached.cachedAt) < ttlMs) {
          return this.executeCached(cached.tokens, context);
        }
      }
    }
    // Dev mode: skip cache entirely — always re-read and re-tokenize
    // so edits to partials and extended base templates are detected

    // Cache miss — load, tokenize, cache
    const source = readFileSync(filePath, "utf-8");
    const mtime = statSync(filePath).mtimeMs;
    const tokens = tokenize(source);
    capCache(this.compiled as Map<string, unknown>, TEMPLATE_CACHE_MAX);
    this.compiled.set(template, { tokens, mtime, cachedAt: Date.now() });
    return this.executeWithSource(source, tokens, context);
  }

  renderString(source: string, data?: Record<string, unknown>): string {
    const context = this.withGlobals(data);

    const key = createHash("md5").update(source).digest("hex");
    const ttlMs = this.cacheTtlSeconds() * 1000;
    const cached = this.compiledStrings.get(key);
    if (cached) {
      if (ttlMs === 0 || (Date.now() - cached.cachedAt) < ttlMs) {
        return this.executeCached(cached.tokens, context);
      }
    }

    const tokens = tokenize(source);
    capCache(this.compiledStrings as Map<string, unknown>, TEMPLATE_CACHE_MAX);
    this.compiledStrings.set(key, { tokens, cachedAt: Date.now() });
    return this.executeCached(tokens, context);
  }

  /** Clear all compiled template caches. */
  clearCache(): void {
    this.compiled.clear();
    this.compiledStrings.clear();
  }

  /** Render a debug dump of a value as HTML — parity with PHP/Ruby/Python.
   * Gated on TINA4_DEBUG=true. Returns empty string in production. */
  renderDump(value: unknown): string {
    return renderDump(value).toString();
  }

  /**
   * Load a template's source, CONFINED under the templates directory.
   *
   * Every path-taking tag ({% include %}, {% extends %}, {% import %},
   * {% from ... import %}) funnels through this one loader, so this single guard
   * confines them all (TAG-DEC-01): a name that is absolute, climbs out with a
   * `..` up-level segment, or resolves through a symlink to a location OUTSIDE
   * the templates root is REFUSED -- the outside file is never read. Template
   * -side analogue of the static-asset confinement (feature 41 / ADR-0050).
   */
  private load(name: string): string {
    // Lexical belt: refuse an absolute path or a `..` up-level segment before
    // touching the filesystem (defense in depth in front of the realpath check).
    if (isAbsolute(name) || name.split(/[\\/]/).includes("..")) {
      throw new Error(`Template path escapes the templates directory: ${name}`);
    }
    const filePath = join(this.templateDir, name);
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      throw new Error(`Template not found: ${filePath}`);
    }
    // Realpath containment: a symlink INSIDE the templates dir whose target
    // resolves OUTSIDE it is refused (the lexical belt cannot see a symlink).
    const root = realpathSync(this.templateDir);
    const real = realpathSync(filePath);
    if (real !== root && !real.startsWith(root + sep)) {
      throw new Error(`Template path escapes the templates directory: ${name}`);
    }
    return readFileSync(real, "utf-8");
  }

  /** Execute pre-tokenized template against context. */
  private executeCached(tokens: Token[], context: Record<string, unknown>): string {
    if (Object.keys(this.tests).length > 0) {
      context.__frond_tests__ = this.tests;
    }

    // Check if first non-text token is an extends block
    for (const [ttype, raw] of tokens) {
      if (ttype === "TEXT") {
        if (raw.trim()) break;
        continue;
      }
      if (ttype === "BLOCK") {
        const [content] = stripTag(raw);
        if (content.startsWith("extends ")) {
          // Extends requires source-based execution for block extraction
          const source = tokenSource(tokens);
          return this.execute(source, context);
        }
      }
      break;
    }
    return this.renderTokens(tokens, context);
  }

  /** Execute with both source and pre-tokenized tokens available. */
  private executeWithSource(source: string, tokens: Token[], context: Record<string, unknown>): string {
    if (Object.keys(this.tests).length > 0) {
      context.__frond_tests__ = this.tests;
    }

    const parentName = extendsTarget(source);
    if (parentName) {
      const parentSource = this.load(parentName);
      const childBlocks = this.extractBlocks(source);
      return this.renderWithBlocks(parentSource, context, childBlocks);
    }

    return this.renderTokens(tokens, context);
  }

  private execute(source: string, context: Record<string, unknown>): string {
    // Inject custom tests into context for evalTest to find
    if (Object.keys(this.tests).length > 0) {
      context.__frond_tests__ = this.tests;
    }

    // Handle extends first
    const parentName = extendsTarget(source);
    if (parentName) {
      const parentSource = this.load(parentName);
      const childBlocks = this.extractBlocks(source);
      return this.renderWithBlocks(parentSource, context, childBlocks);
    }

    return this.renderTokens(tokenize(source), context);
  }

  private extractBlocks(source: string): Record<string, string> {
    const blocks: Record<string, string> = {};
    const blockOpen = /\{%[-\s]*block\s+(\w+)\s*[-]?%\}/g;
    const blockClose = /\{%[-\s]*endblock\s*[-]?%\}/g;

    let pos = 0;
    while (pos < source.length) {
      blockOpen.lastIndex = pos;
      const mOpen = blockOpen.exec(source);
      if (!mOpen) break;

      const name = mOpen[1];
      const contentStart = mOpen.index + mOpen[0].length;
      let depth = 1;
      let scan = contentStart;

      while (depth > 0 && scan < source.length) {
        blockOpen.lastIndex = scan;
        blockClose.lastIndex = scan;
        const nextOpen = blockOpen.exec(source);
        const nextClose = blockClose.exec(source);

        if (!nextClose) break; // malformed — no matching endblock

        if (nextOpen && nextOpen.index < nextClose.index) {
          depth++;
          scan = nextOpen.index + nextOpen[0].length;
        } else {
          depth--;
          if (depth === 0) {
            blocks[name] = source.slice(contentStart, nextClose.index);
            pos = nextClose.index + nextClose[0].length;
            break;
          }
          scan = nextClose.index + nextClose[0].length;
        }
      }

      if (depth > 0) {
        // Unclosed {% block %} (or a cut-short {% endblock % whose %} is
        // missing, so the close regex never matches) — fail loud
        // (tina4#286/#290) rather than silently dropping the body. Still
        // bounded: we throw, we never loop (tina4#271).
        throw new FrondSyntaxError(
          `{% block ${name} %} is never closed (missing or malformed {% endblock %})`,
        );
      }
    }
    return blocks;
  }

  /**
   * Depth-aware block substitution against `source` (typically the
   * fully-resolved root template).
   *
   * A single regex `.replace()` pass (the flat `pattern` this replaces in
   * renderWithBlocks) pairs an OUTER block's open tag with the FIRST
   * `{% endblock %}` found -- which, when the outer block wraps a NESTED
   * `{% block %}`, is the nested block's own close tag, not the outer's.
   * That silently truncates the outer block's captured content and drops
   * everything after the inner endblock (the root-nested-block
   * content-loss bug). This scans with an open/close depth counter
   * instead (mirroring extractBlocks), so an outer block always captures
   * its FULL body, nested child blocks included.
   *
   * The content chosen for each block -- the child override in `blocks`
   * if present, else the block's own default body -- is then recursively
   * substituted against the SAME `blocks` map before being tokenized and
   * rendered, so a block nested inside another block resolves correctly
   * regardless of which template in the inheritance chain declared the
   * nesting (the root, an intermediate, however many levels deep).
   *
   * `{{ parent() }}` / `{{ super() }}` inside a block still render that
   * block's OWN default content at this level (lazy, on first call).
   */
  private substituteBlocks(
    source: string,
    blocks: Record<string, string>,
    context: Record<string, unknown>,
    table: SpliceTable = newSpliceTable(),
  ): string {
    const blockOpen = /\{%[-\s]*block\s+(\w+)\s*[-]?%\}/g;
    const blockClose = /\{%[-\s]*endblock\s*[-]?%\}/g;
    const engine = this;
    const pieces: string[] = [];
    let pos = 0;

    while (pos < source.length) {
      blockOpen.lastIndex = pos;
      const mOpen = blockOpen.exec(source);
      if (!mOpen) {
        pieces.push(source.slice(pos));
        break;
      }

      pieces.push(source.slice(pos, mOpen.index)); // untouched text before the tag

      const name = mOpen[1];
      const contentStart = mOpen.index + mOpen[0].length;
      let depth = 1;
      let scan = contentStart;
      let closeMatch: RegExpExecArray | null = null;

      while (depth > 0 && scan < source.length) {
        blockOpen.lastIndex = scan;
        blockClose.lastIndex = scan;
        const nextOpen = blockOpen.exec(source);
        const nextClose = blockClose.exec(source);

        if (!nextClose) break; // malformed — no matching endblock

        if (nextOpen && nextOpen.index < nextClose.index) {
          depth++;
          scan = nextOpen.index + nextOpen[0].length;
        } else {
          depth--;
          if (depth === 0) {
            closeMatch = nextClose;
          } else {
            scan = nextClose.index + nextClose[0].length;
          }
        }
      }

      if (!closeMatch) {
        // Unclosed {% block %} — fail loud (tina4#286/#290), matching
        // extractBlocks, rather than silently keeping the rest verbatim.
        throw new FrondSyntaxError(
          `{% block ${name} %} is never closed (missing or malformed {% endblock %})`,
        );
      }

      const parentContent = source.slice(contentStart, closeMatch.index);
      const blockSource = blocks[name] ?? parentContent;
      const resolvedSource = engine.substituteBlocks(blockSource, blocks, context, table);

      let renderedParent: SafeString | null = null;
      const getParent = (): SafeString => {
        if (renderedParent === null) {
          renderedParent = new SafeString(
            engine.renderTokens(tokenize(parentContent), context),
          );
        }
        return renderedParent;
      };

      const blockCtx = { ...context, parent: getParent, super: getParent };
      // The body is rendered here, once; its output goes back in as a
      // placeholder so the enclosing pass never re-parses it.
      const output = engine.renderSpliced(resolvedSource, table, blockCtx);
      const key = `\x00FROND_BLOCK_${table.nonce}_${table.out.size}\x00`;
      // The layout's own content has no parent: a parent() in it prints nothing.
      const inherited = parentContent.replace(PARENT_CALL, "");
      const ownSource = withBlockSources(resolvedSource, table).replace(PARENT_CALL, () => inherited);
      table.out.set(key, { output, source: ownSource });
      pieces.push(key);
      pos = closeMatch.index + closeMatch[0].length;
    }

    return pieces.join("");
  }

  /**
   * Render `source` whose block bodies were replaced by placeholders.
   *
   * substituteBlocks renders every block body ONCE and leaves a placeholder in
   * its place; the rendered text is put back here at TOKEN level, as literal
   * TEXT, after the surrounding template source has been tokenized, so block
   * output is never parsed again: a context value such as `{{7*7}}` printed
   * inside a block stays literal, exactly as it does in a template without
   * extends (no template injection through inheritance).
   *
   * A `{% live %}` region is the exception: its SOURCE is rendered again on every
   * refresh, so a block in one goes in as template source (its own, not its
   * output). Data still never becomes template code, and the refresh shows the
   * block with fresh data.
   *
   * A block tag inside a `{{ }}` / `{% %}` tag would put the output into
   * expression source, so it is refused.
   */
  private renderSpliced(source: string, table: SpliceTable, context: Record<string, unknown>): string {
    const tokens: Token[] = [];
    // Same region handleLive gives a live body: from {% live %} to the FIRST
    // {% endlive %}.
    let inLive = false;
    for (const [ttype, val] of tokenize(source)) {
      if (ttype === "BLOCK") inLive = insideLive(val, inLive);
      table.re.lastIndex = 0;
      if (ttype === "COMMENT" || !table.re.test(val)) {
        tokens.push([ttype, val]);
        continue;
      }
      if (ttype !== "TEXT") {
        throw new FrondSyntaxError("a {% block %} cannot be placed inside a {{ }} or {% %} tag");
      }
      if (inLive) {
        tokens.push(...liveTokens(val, table));
        continue;
      }
      // One TEXT token per source TEXT token, exactly as tokenize would have
      // produced from the substituted text, so {%- -%} trims the same text it
      // always did. A run that was only placeholders for empty output produced
      // no token before, so it produces none.
      table.re.lastIndex = 0;
      const text = val.replace(table.re, (key) => table.out.get(key)!.output);
      if (text !== "") tokens.push(["TEXT", text]);
    }
    return this.renderTokens(tokens, context);
  }

  private renderWithBlocks(
    parentSource: string,
    context: Record<string, unknown>,
    childBlocks: Record<string, string>,
  ): string {
    // --- Multi-level extends: check if parent itself extends a grandparent ---
    const grandparentName = extendsTarget(parentSource);
    if (grandparentName) {
      const grandparentSource = this.load(grandparentName);

      // Extract block defaults defined in the parent template
      const parentBlocks = this.extractBlocks(parentSource);

      // Child blocks override parent blocks at the same name
      const mergedBlocks: Record<string, string> = { ...parentBlocks, ...childBlocks };

      // Resolve nested blocks: if a block value contains {% block inner %} tags,
      // replace them with mergedBlocks values too
      const nestedBlockRe = /\{%[-\s]*block\s+(\w+)\s*[-]?%\}([\s\S]*?)\{%[-\s]*endblock\s*[-]?%\}/g;
      let changed = true;
      while (changed) {
        changed = false;
        for (const name of Object.keys(mergedBlocks)) {
          const resolved = mergedBlocks[name].replace(nestedBlockRe, (_m, innerName: string, innerDefault: string) => {
            return mergedBlocks[innerName] ?? innerDefault;
          });
          if (resolved !== mergedBlocks[name]) {
            mergedBlocks[name] = resolved;
            changed = true;
          }
        }
      }

      // Recurse up the chain (handles 3+, 4+, ... levels)
      return this.renderWithBlocks(grandparentSource, context, mergedBlocks);
    }

    // --- Leaf parent (no extends) — resolve blocks and render ---
    // First pass: depth-aware block substitution (handles a block nested
    // inside another block at ANY level of the chain, including the root
    // itself — see substituteBlocks).
    const table = newSpliceTable();
    const result = this.substituteBlocks(parentSource, childBlocks, context, table);
    // Render the root's own tokens (text, vars outside blocks); the
    // already-rendered block output is spliced back in as literal text and is
    // NOT rendered a second time.
    return this.renderSpliced(result, table, context);
  }

  private dispatchBlock(
    tokens: Token[],
    start: number,
    content: string,
    tag: string,
    context: Record<string, unknown>,
  ): BlockHandlerResult {
    if (!this.tagPermitted(tag)) return { next: this.skipDeniedTag(tokens, start, tag, content) };
    const handler = this.blockHandlers[tag];
    if (handler) return handler(tokens, start, content, context);
    if (tag === "block" || tag === "endblock" || tag === "extends") return { next: start + 1 };
    if (tag !== "" && !TERMINATOR_TAGS.has(tag)) {
      throw new Error(
        `Frond: unknown tag "${tag}" -- known tags are: ${[...KNOWN_TAGS].sort().join(", ")}`,
      );
    }
    return { next: start + 1 };
  }

  private renderTextToken(tokens: Token[], index: number, output: string[]): number {
    output.push(tokens[index][1]);
    return index + 1;
  }

  private renderVarToken(tokens: Token[], index: number, context: Record<string, unknown>, output: string[]): number {
    const [content, stripB, stripA] = stripTag(tokens[index][1]);
    if (stripB && output.length > 0) output[output.length - 1] = output[output.length - 1].trimEnd();
    const result = this.evalVar(content, context);
    output.push(result !== null && result !== undefined ? String(result) : "");
    if (stripA && index + 1 < tokens.length && tokens[index + 1][0] === "TEXT") {
      tokens[index + 1] = ["TEXT", tokens[index + 1][1].trimStart()];
    }
    return index + 1;
  }

  private renderBlockToken(tokens: Token[], index: number, context: Record<string, unknown>, output: string[]): number {
    const [content, stripB, stripA] = stripTag(tokens[index][1]);
    if (stripB && output.length > 0) output[output.length - 1] = output[output.length - 1].trimEnd();
    const tag = content.split(/\s+/)[0] || "";
    if (stripA && index + 1 < tokens.length && tokens[index + 1][0] === "TEXT") {
      tokens[index + 1] = ["TEXT", tokens[index + 1][1].trimStart()];
    }
    let next: number;
    if (tag === "if" && this.tagPermitted(tag)) {
      const [result, after] = this.handleIf(tokens, index, context);
      output.push(result);
      next = after;
    } else if (tag === "for" && this.tagPermitted(tag)) {
      const [result, after] = this.handleFor(tokens, index, context);
      output.push(result);
      next = after;
    } else {
      const block = this.dispatchBlock(tokens, index, content, tag, context);
      if (block.output !== undefined) output.push(block.output);
      next = block.next;
    }
    if (stripA && next < tokens.length && tokens[next][0] === "TEXT") {
      tokens[next] = ["TEXT", tokens[next][1].trimStart()];
    }
    return next;
  }

  private renderTokens(tokens: Token[], context: Record<string, unknown>): string {
    // Expose this instance's filter engine to the module-level evalExpr so a
    // filter pipe resolves at any expression depth with the right (custom)
    // filters. The currently-rendering engine always wins — an included/macro
    // template rendered by another engine re-stamps its own here. (#171)
    (context as { __frond_apply_filters__?: unknown }).__frond_apply_filters__ = this._applyFiltersBound;

    const output: string[] = [];
    let i = 0;

    while (i < tokens.length) {
      const [ttype] = tokens[i];

      if (ttype === "TEXT") {
        i = this.renderTextToken(tokens, i, output);
      } else if (ttype === "COMMENT") {
        i++;
      } else if (ttype === "VAR") {
        i = this.renderVarToken(tokens, i, context, output);
      } else if (ttype === "BLOCK") {
        i = this.renderBlockToken(tokens, i, context, output);
      } else {
        i++;
      }
    }

    return output.join("");
  }

  /**
   * May this filter RUN under the current sandbox?
   *
   * The escaping decision has to ask this rather than read the filter name out of
   * the source. Node carries safety as a FLAG rather than as a value-level marker
   * (Python and Ruby return a SafeString, PHP prepends a RAW_MARKER -- all three
   * produced only by actually running the filter), so here the name alone was
   * enough to suppress auto-escaping even when the filter was denied and skipped.
   */
  private filterPermitted(name: string): boolean {
    if (!this._sandbox || this._allowedFilters === null) return true;
    return this._allowedFilters.has(name);
  }

  /**
   * May this tag run under the current sandbox?
   *
   * One gate for every tag, so the allow-list governs the whole tag vocabulary
   * instead of the four names that happened to be checked individually.
   */
  private tagPermitted(tag: string): boolean {
    if (!this._sandbox || this._allowedTags === null) return true;
    if (!GATEABLE_TAGS.has(tag)) return true; // structural, not an author capability
    return this._allowedTags.has(tag);
  }

  private applyFilterValue(
    value: unknown,
    fname: string,
    args: unknown[],
    context: Record<string, unknown>,
  ): unknown {
    const [realFname, tailPath] = splitFilterNameAndPath(fname);
    if (tailPath) {
      let applied = false;
      if (realFname === "first") {
        value = Array.isArray(value) ? value[0] ?? null : null;
        applied = true;
      } else if (realFname === "last") {
        value = Array.isArray(value) ? value[value.length - 1] ?? null : null;
        applied = true;
      } else if (this.filters[realFname]) {
        value = this.filters[realFname](value, ...args);
        applied = true;
      }
      if (applied) return evalExpr("__frondFilterTmp." + tailPath, { __frondFilterTmp: value });
    }

    const fn = this.filters[fname];
    if (fn) return fn(value, ...args);
    const comparison = fname.match(FILTER_COMPARISON_RE);
    if (!comparison) return evalExpr(fname, context);
    const comparisonFn = this.filters[comparison[1]];
    if (comparisonFn) value = comparisonFn(value, ...args);
    const right = evalExpr(comparison[3].trim(), context);
    switch (comparison[2]) {
      case "!=": return value !== right;
      case "==": return value === right;
      case ">=": return (value as number) >= (right as number);
      case "<=": return (value as number) <= (right as number);
      case ">": return (value as number) > (right as number);
      case "<": return (value as number) < (right as number);
      default: return value;
    }
  }

  /**
   * Consume a denied tag WITHOUT running it, returning the index past its body.
   *
   * Advancing a single token past a body-owning tag would leave the body's tokens
   * to render at the TOP level, leaking exactly the content the sandbox denied.
   */
  private skipDeniedTag(tokens: Token[], start: number, tag: string, content: string): number {
    const closeTag = BLOCK_TAG_ENDS[tag];
    // {% set x = 1 %} is an assignment and owns no body; {% set x %}...{% endset %}
    // captures one. Same exact-"=" test the dispatch uses.
    if (closeTag === undefined || (tag === "set" && content.includes("="))) return start + 1;
    return this.skipBlock(tokens, start, tag, closeTag);
  }

  private skipBlock(tokens: Token[], start: number, openTag: string, closeTag: string): number {
    let depth = 0;
    let i = start + 1;
    while (i < tokens.length) {
      if (tokens[i][0] === "BLOCK") {
        const [content] = stripTag(tokens[i][1]);
        const tag = content.split(/\s+/)[0] || "";
        // A nested assignment-form set opens no body, so it must not nest -- counting
        // it would consume past the real {% endset %} and swallow trailing content.
        if (tag === openTag && !(openTag === "set" && content.includes("="))) depth++;
        else if (tag === closeTag) {
          if (depth === 0) return i + 1;
          depth--;
        }
      }
      i++;
    }
    return i;
  }

  /**
   * Apply a parsed filter chain to an already-evaluated value. This is the
   * instance-aware filter engine used by `evalExpr` (via the
   * `__frond_apply_filters__` hook in the render context) so filters resolve
   * with this Frond's registered/custom filters at ANY nesting depth — inside
   * concat operands, ternary branches, and parenthesised sub-expressions — not
   * only at the top-level {{ }} output. Mirrors the filter loop in
   * `evalVarRaw`: `first`/`last` tail-paths, registered `this.filters`, and the
   * trailing-comparison form (`length != 1`). Auto-escaping stays the caller's
   * concern (`evalVarInner`). (#171)
   */
  private applyFilters(
    value: unknown,
    filters: [string, unknown[]][],
    context: Record<string, unknown>,
  ): unknown {
    for (const [fname, rawArgs] of filters) {
      const args = rawArgs.map((a) => (a instanceof VarRef ? evalExpr(a.name, context) : a));
      if (fname === "raw" || fname === "safe") continue;

      // Sandbox: a blocked filter is silently skipped (value passes through
      // unchanged) — same gate as evalVarInner. applyFilters is reached by the
      // folded filter pipe in evalExpr (`x|f ~ y`, #171), so without this gate a
      // non-allow-listed filter would run in sandbox mode.
      if (!this.filterPermitted(fname)) continue;
      value = this.applyFilterValue(value, fname, args, context);
    }
    return value;
  }

  private evalVar(expr: string, context: Record<string, unknown>): unknown {
    // Check for top-level ternary BEFORE splitting filters so that
    // expressions like ``products|length != 1 ? "s" : ""`` work correctly.
    const ternaryIdx = findTernary(expr);
    if (ternaryIdx !== -1) {
      const condPart = expr.slice(0, ternaryIdx).trim();
      const rest = expr.slice(ternaryIdx + 1);
      const colonIdx = findColon(rest);
      if (colonIdx !== -1) {
        const truePart = rest.slice(0, colonIdx).trim();
        const falsePart = rest.slice(colonIdx + 1).trim();
        const cond = this.evalVarRaw(condPart, context);
        return cond ? this.evalVar(truePart, context) : this.evalVar(falsePart, context);
      }
    }

    return this.evalVarInner(expr, context);
  }

  private evalVarRaw(expr: string, context: Record<string, unknown>): unknown {
    // F6/ADR-0077: gate the whole condition/RHS so a comparison or iterable
    // cannot leak a blocked variable.
    if (this._sandbox && !this.sandboxExprOk(expr)) return null;
    const [varName, filters] = parseFilterChain(expr);
    let value = evalExpr(varName, context);
    for (const [fname, rawArgs] of filters) {
      const args = rawArgs.map((a) => (a instanceof VarRef ? evalExpr(a.name, context) : a));
      if (fname === "raw" || fname === "safe") continue;

      // Sandbox: a blocked filter is silently skipped (value passes through
      // unchanged) — same gate as evalVarInner. evalVarRaw is reached by a
      // ternary condition (`x|f ? a : b`), evalComparison, and set, none of
      // which gated filters before, so a non-allow-listed filter could run.
      if (!this.filterPermitted(fname)) continue;
      value = this.applyFilterValue(value, fname, args, context);
    }
    return value;
  }

  /**
   * Apply the no-argument filters that are common enough to avoid generic
   * dispatch. Keeping this table separate from evalVarInner makes the
   * expression pipeline easier to audit without changing filter order.
   */
  private applyFastFilter(name: string, value: unknown): { handled: boolean; value: unknown } {
    const handler = FAST_FILTERS[name];
    return handler ? { handled: true, value: handler(value) } : { handled: false, value };
  }

  private applyRenderedFilter(value: unknown, fname: string, args: unknown[]): unknown {
    const [realFname, tailPath] = splitFilterNameAndPath(fname);
    if (tailPath) {
      let applied = false;
      if (realFname === "first") {
        value = Array.isArray(value) ? value[0] ?? null : null;
        applied = true;
      } else if (realFname === "last") {
        value = Array.isArray(value) ? value[value.length - 1] ?? null : null;
        applied = true;
      } else if (this.filters[realFname]) {
        value = this.filters[realFname](value, ...args);
        applied = true;
      }
      if (applied) return evalExpr("__frondFilterTmp." + tailPath, { __frondFilterTmp: value });
    }
    if (args.length === 0) {
      const fast = this.applyFastFilter(fname, value);
      if (fast.handled) return fast.value;
    }
    const fn = this.filters[fname];
    return fn ? fn(value, ...args) : value;
  }

  /**
   * Sandbox gate for a WHOLE expression (F6/ADR-0077): refuse a dunder walk or
   * a root variable outside the allow-list. Applied to output, if conditions,
   * set right-hand sides and for iterables so none can smuggle a blocked
   * variable past the per-output gate.
   */
  private sandboxExprOk(expr: string): boolean {
    if (!this._sandbox) return true;
    if (expr.includes("__")) return false;
    if (this._allowedVars === null) return true;
    const stripped = expr.replace(SANDBOX_STRING_RE, "");
    let m: RegExpExecArray | null;
    SANDBOX_IDENT_RE.lastIndex = 0;
    while ((m = SANDBOX_IDENT_RE.exec(stripped)) !== null) {
      const ident = m[1];
      if (SANDBOX_EXPR_KEYWORDS.has(ident.toLowerCase())) continue;
      if (ident in this.filters) continue;
      if (!this._allowedVars.has(ident)) return false;
    }
    return true;
  }

  private resolveConcatenation(
    expr: string,
    context: Record<string, unknown>,
  ): { handled: boolean; value: unknown } {
    if (findOutsideQuotes(expr, "~") < 0) return { handled: false, value: undefined };
    let value = evalExpr(expr, context);
    if (value instanceof SafeString) return { handled: true, value: value.value };
    if (this._autoEscape && typeof value === "string") value = htmlEscape(value);
    else if (this._autoEscape && isEscapableStructured(value)) value = htmlEscape(toOutputString(value));
    return { handled: true, value };
  }

  private applyRenderedFilters(
    value: unknown,
    filters: [string, unknown[]][],
    context: Record<string, unknown>,
  ): { value: unknown; safe: boolean } {
    let safe = false;
    for (const [fname, rawArgs] of filters) {
      const args = rawArgs.map((a) => (a instanceof VarRef ? evalExpr(a.name, context) : a));
      if (fname === "raw" || fname === "safe") {
        if (this.filterPermitted(fname)) safe = true;
        continue;
      }
      // F2/ADR-0077: do NOT keep a persistent "safe" flag for escape/e. The
      // filter returns a SafeString; if a later filter (replace/format/join)
      // transforms it, the result is a plain string and is re-escaped at
      // output. Keeping a safe flag here let post-escape filters emit raw.
      if (!this.filterPermitted(fname)) continue;
      value = this.applyRenderedFilter(value, fname, args);
    }
    return { value, safe };
  }

  private evalVarInner(expr: string, context: Record<string, unknown>): unknown {
    const [varName, filters] = parseFilterChain(expr);
    if (this._sandbox && !this.sandboxExprOk(expr)) return "";
    const concatenated = this.resolveConcatenation(expr, context);
    if (concatenated.handled) return concatenated.value;
    const applied = this.applyRenderedFilters(evalExpr(varName, context), filters, context);
    let value = applied.value;

    // SafeString instances are already rendered/safe
    if (value instanceof SafeString) {
      return value.value;
    }

    // Auto-escape HTML unless marked safe or auto-escape is disabled. A plain
    // string is escaped directly; an array/object is escaped on its rendered
    // string form (F4/ADR-0077) -- before this, only string values were
    // escaped, so {{ items }} holding markup emitted it raw.
    if (!applied.safe && this._autoEscape) {
      if (typeof value === "string") {
        value = htmlEscape(value);
      } else if (isEscapableStructured(value)) {
        value = new SafeString(htmlEscape(toOutputString(value)));
      }
    }

    return value;
  }

  private pushIfBranch(
    branches: [string | null, Token[]][],
    condition: string | null,
    branchTokens: Token[],
    stripBefore: boolean,
  ): void {
    if (stripBefore && branchTokens.length > 0 && branchTokens[branchTokens.length - 1][0] === "TEXT") {
      const last = branchTokens[branchTokens.length - 1];
      branchTokens[branchTokens.length - 1] = ["TEXT", last[1].trimEnd()];
    }
    branches.push([condition, branchTokens]);
  }

  private collectIfBranches(
    tokens: Token[],
    start: number,
    conditionExpr: string,
  ): { branches: [string | null, Token[]][]; next: number } {
    const branches: [string | null, Token[]][] = [];
    let currentTokens: Token[] = [];
    let currentCond: string | null = conditionExpr;
    let depth = 0;
    let i = start + 1;
    while (i < tokens.length) {
      const [ttype, raw] = tokens[i];
      if (ttype !== "BLOCK") {
        currentTokens.push(tokens[i]);
        i++;
        continue;
      }
      const [tagContent, tagStripB, tagStripA] = stripTag(raw);
      const tag = tagContent.split(/\s+/)[0] || "";
      if (tag === "if") {
        depth++;
        currentTokens.push(tokens[i]);
      } else if (tag === "endif" && depth > 0) {
        depth--;
        currentTokens.push(tokens[i]);
      } else if (tag === "endif") {
        this.pushIfBranch(branches, currentCond, currentTokens, tagStripB);
        if (tagStripA && i + 1 < tokens.length && tokens[i + 1][0] === "TEXT") {
          tokens[i + 1] = ["TEXT", tokens[i + 1][1].trimStart()];
        }
        return { branches, next: i + 1 };
      } else if ((tag === "elseif" || tag === "elif") && depth === 0) {
        this.pushIfBranch(branches, currentCond, currentTokens, tagStripB);
        currentCond = tagContent.slice(tag.length).trim();
        currentTokens = [];
      } else if (tag === "else" && depth === 0) {
        this.pushIfBranch(branches, currentCond, currentTokens, tagStripB);
        currentCond = null;
        currentTokens = [];
      } else {
        currentTokens.push(tokens[i]);
      }
      i++;
    }
    return { branches, next: i };
  }

  private handleIf(tokens: Token[], start: number, context: Record<string, unknown>): [string, number] {
    const [content] = stripTag(tokens[start][1]);
    const conditionExpr = content.slice(3).trim(); // Remove 'if '
    const { branches, next } = this.collectIfBranches(tokens, start, conditionExpr);

    // Evaluate branches
    for (const [cond, branchTokens] of branches) {
      if (cond === null || evalComparison(cond, context, this.evalVarRaw.bind(this))) {
        return [this.renderTokens([...branchTokens], context), next];
      }
    }

    return ["", next];
  }

  private collectForTokens(tokens: Token[], start: number): { bodyTokens: Token[]; elseTokens: Token[]; next: number } {
    const bodyTokens: Token[] = [];
    const elseTokens: Token[] = [];
    let inElse = false;
    let forDepth = 0;
    let ifDepth = 0;
    let i = start + 1;
    while (i < tokens.length) {
      const token = tokens[i];
      if (token[0] !== "BLOCK") {
        (inElse ? elseTokens : bodyTokens).push(token);
        i++;
        continue;
      }
      const [tagContent] = stripTag(token[1]);
      const tag = tagContent.split(/\s+/)[0] || "";
      if (tag === "for") forDepth++;
      else if (tag === "endfor" && forDepth > 0) forDepth--;
      else if (tag === "endfor") return { bodyTokens, elseTokens, next: i + 1 };
      else if (tag === "if") ifDepth++;
      else if (tag === "endif") ifDepth--;
      else if (tag === "else" && forDepth === 0 && ifDepth === 0) {
        inElse = true;
        i++;
        continue;
      }
      (inElse ? elseTokens : bodyTokens).push(token);
      i++;
    }
    return { bodyTokens, elseTokens, next: i };
  }

  private forItems(iterable: unknown): { items: unknown[]; isDict: boolean } {
    const isDict = typeof iterable === "object" && iterable !== null && !Array.isArray(iterable);
    if (isDict) return { items: Object.entries(iterable as Record<string, unknown>), isDict: true };
    return { items: Array.isArray(iterable) ? iterable : [], isDict: false };
  }

  private handleFor(tokens: Token[], start: number, context: Record<string, unknown>): [string, number] {
    const [content] = stripTag(tokens[start][1]);
    const forMatch = content.match(/^for\s+(\w+)(?:\s*,\s*(\w+))?\s+in\s+(.+)/);
    if (!forMatch) return ["", start + 1];

    const var1 = forMatch[1];
    const var2 = forMatch[2] || null;
    const { bodyTokens, elseTokens, next: i } = this.collectForTokens(tokens, start);

    // Evaluate iterable
    const iterableExpr = forMatch[3].trim();
    const iterable = (this._sandbox && !this.sandboxExprOk(iterableExpr))
      ? null
      : evalExpr(iterableExpr, context);
    const { items, isDict } = this.forItems(iterable);
    if (items.length === 0) return [elseTokens.length ? this.renderTokens([...elseTokens], context) : "", i];

    const output: string[] = [];

    // Reusable loop object — mutated each iteration to avoid allocation
    const loopObj: Record<string, unknown> = {
      index: 0,
      index0: 0,
      first: false,
      last: false,
      length: items.length,
      revindex: 0,
      revindex0: 0,
      even: false,
      odd: false,
    };

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      loopObj.index = idx + 1;
      loopObj.index0 = idx;
      loopObj.first = idx === 0;
      loopObj.last = idx === items.length - 1;
      loopObj.revindex = items.length - idx;
      loopObj.revindex0 = items.length - idx - 1;
      loopObj.even = (idx + 1) % 2 === 0;
      loopObj.odd = (idx + 1) % 2 !== 0;
      const locals: Record<string, unknown> = { loop: loopObj };
      if (isDict) {
        const [key, value] = item as [string, unknown];
        locals[var1] = key;
        if (var2) locals[var2] = value;
      } else if (var2) {
        locals[var1] = idx;
        locals[var2] = item;
      } else {
        locals[var1] = item;
      }
      const loopCtx = new Proxy(locals, {
        get(target, prop: string) { return prop in target ? target[prop] : context[prop]; },
        set(target, prop: string, value) { target[prop] = value; return true; },
        has(target, prop: string) { return prop in target || prop in context; },
        ownKeys() { return [...new Set([...Object.keys(locals), ...Object.keys(context)])]; },
        getOwnPropertyDescriptor(target, prop: string) {
          if (prop in target) return { configurable: true, enumerable: true, value: target[prop] };
          if (prop in context) return { configurable: true, enumerable: true, value: context[prop] };
          return undefined;
        },
      }) as Record<string, unknown>;
      output.push(this.renderTokens([...bodyTokens], loopCtx));
    }

    return [output.join(""), i];
  }

  private handleSet(content: string, context: Record<string, unknown>): void {
    const m = content.match(/^set\s+(\w+)\s*=\s*([\s\S]+)/);
    if (m) {
      const name = m[1];
      const expr = m[2].trim();
      context[name] = this.evalVarRaw(expr, context);
    }
  }

  private handleInclude(content: string, context: Record<string, unknown>): string {
    const ignoreMissing = content.includes("ignore missing");
    const cleanContent = content.replace("ignore missing", "").trim();

    const m = cleanContent.match(/^include\s+["'](.+?)["'](?:\s+with\s+(.+))?/);
    if (!m) return "";

    const filename = m[1];
    const withExpr = m[2];

    let source: string;
    try {
      source = this.load(filename);
    } catch (err) {
      // A genuinely missing optional include is silenced; an escape/other error
      // is re-thrown with its own message (so a confinement refusal is loud, not
      // masked as "not found").
      if (ignoreMissing) return "";
      throw err;
    }

    const incContext = { ...context };
    if (withExpr) {
      const extra = evalExpr(withExpr, context);
      if (typeof extra === "object" && extra !== null) {
        Object.assign(incContext, extra);
      }
    }

    return this.execute(source, incContext);
  }

  private handleMacro(tokens: Token[], start: number, context: Record<string, unknown>): number {
    const [content] = stripTag(tokens[start][1]);
    const m = content.match(/^macro\s+(\w+)\s*\(([^)]*)\)/);
    if (!m) {
      // Skip to endmacro
      let i = start + 1;
      while (i < tokens.length) {
        if (tokens[i][0] === "BLOCK" && tokens[i][1].includes("endmacro")) {
          return i + 1;
        }
        i++;
      }
      return i;
    }

    const macroName = m[1];
    const params = Frond.parseMacroParams(m[2]);

    // Collect body tokens
    const bodyTokens: Token[] = [];
    let i = start + 1;
    while (i < tokens.length) {
      if (tokens[i][0] === "BLOCK" && tokens[i][1].includes("endmacro")) {
        i++;
        break;
      }
      bodyTokens.push(tokens[i]);
      i++;
    }

    // Register macro as callable
    const engine = this;
    const capturedContext = { ...context };
    context[macroName] = (...args: unknown[]) => {
      const macroCtx: Record<string, unknown> = { ...capturedContext };
      for (let pi = 0; pi < params.length; pi++) {
        const [pname, pdefault] = params[pi];
        macroCtx[pname] = pi < args.length ? args[pi] : pdefault;
      }
      return new SafeString(engine.renderTokens([...bodyTokens], macroCtx));
    };

    return i;
  }

  /**
   * Parse a macro parameter list into [name, default] pairs.
   *
   * Handles: name, name="default", name='default'. Splitting on "," alone left a
   * defaulted parameter literally NAMED `greeting='Hello'`, so the body's
   * {{ greeting }} matched nothing (rendered empty) AND the caller's positional
   * argument was stored under that junk key and lost. Mirrors the Python master's
   * _parse_macro_params. The default is null when none is declared.
   */
  static parseMacroParams(rawParams: string): Array<[string, string | null]> {
    return rawParams
      .split(",")
      .map(p => p.trim())
      .filter(Boolean)
      .map(p => {
        const eq = p.indexOf("=");
        if (eq === -1) return [p, null] as [string, string | null];
        const name = p.slice(0, eq).trim();
        let dflt = p.slice(eq + 1).trim();
        if (
          dflt.length >= 2 &&
          ((dflt.startsWith('"') && dflt.endsWith('"')) ||
            (dflt.startsWith("'") && dflt.endsWith("'")))
        ) {
          dflt = dflt.slice(1, -1);
        }
        return [name, dflt] as [string, string | null];
      });
  }

  /**
   * {% import "file" as alias %} -- load EVERY macro in a file under one namespace.
   *
   * The alias is bound as a plain object of macro functions, so {{ alias.greet(x) }}
   * resolves through the engine's existing dotted-call path and each macro keeps the
   * same argument binding, default handling and SafeString output as any other macro.
   * A namespace object (not a class) is deliberate: a function stored as a class
   * attribute binds as a method and would inject the namespace as the first argument,
   * which is exactly the argument-shift bug the Python master carried (fixed there
   * with types.SimpleNamespace). Both import forms must render identically.
   */
  private handleImportAs(content: string, context: Record<string, unknown>): void {
    const m = content.match(/^import\s+["'](.+?)["']\s+as\s+(\w+)/);
    if (!m) return;

    const filename = m[1];
    const alias = m[2];
    const namespace: Record<string, unknown> = {};

    const source = this.load(filename);
    for (const definition of this.collectMacroDefinitions(tokenize(source))) {
      namespace[definition.name] = this.createMacro(definition, context);
    }

    context[alias] = namespace;
  }

  private handleFromImport(content: string, context: Record<string, unknown>): void {
    const m = content.match(/^from\s+["'](.+?)["']\s+import\s+(.+)/);
    if (!m) return;

    const filename = m[1];
    const names = m[2].split(",").map(n => n.trim()).filter(Boolean);

    const source = this.load(filename);
    for (const definition of this.collectMacroDefinitions(tokenize(source))) {
      if (names.includes(definition.name)) {
        // Add each selected macro before capturing the next one, preserving the
        // historical ability for a later macro to call an earlier macro.
        context[definition.name] = this.createMacro(definition, context);
      }
    }
  }

  private collectMacroDefinitions(tokens: Token[]): MacroDefinition[] {
    const definitions: MacroDefinition[] = [];
    let i = 0;
    while (i < tokens.length) {
      if (tokens[i][0] !== "BLOCK") {
        i++;
        continue;
      }
      const [tagContent] = stripTag(tokens[i][1]);
      if ((tagContent.split(/\s+/)[0] || "") !== "macro") {
        i++;
        continue;
      }
      const macroMatch = tagContent.match(/^macro\s+(\w+)\s*\(([^)]*)\)/);
      if (!macroMatch) {
        i++;
        continue;
      }

      const bodyTokens: Token[] = [];
      i++;
      while (i < tokens.length) {
        if (tokens[i][0] === "BLOCK" && tokens[i][1].includes("endmacro")) {
          i++;
          break;
        }
        bodyTokens.push(tokens[i]);
        i++;
      }
      definitions.push({
        name: macroMatch[1],
        params: Frond.parseMacroParams(macroMatch[2]),
        bodyTokens,
      });
    }
    return definitions;
  }

  private createMacro(definition: MacroDefinition, context: Record<string, unknown>): (...args: unknown[]) => SafeString {
    const capturedBody = [...definition.bodyTokens];
    const capturedParams = [...definition.params];
    const capturedCtx = { ...context };
    const engine = this;
    return (...args: unknown[]) => {
      const macroCtx: Record<string, unknown> = { ...capturedCtx };
      for (let pi = 0; pi < capturedParams.length; pi++) {
        const [pname, pdefault] = capturedParams[pi];
        macroCtx[pname] = pi < args.length ? args[pi] : pdefault;
      }
      return new SafeString(engine.renderTokens([...capturedBody], macroCtx));
    };
  }

  /**
   * Collect the body tokens of a {% <openTag> %}...{% end<openTag> %} block,
   * starting from the token after the opening tag (start + 1). Nested same-tag
   * blocks are kept in the body and balanced by depth; the matching closing tag is
   * consumed but NOT included. Returns [bodyTokens, indexAfterClosingTag].
   *
   * canNest guards the open-tag count: handleSetBlock passes it so the inline
   * {% set x = 1 %} form (which has no {% endset %}) never opens a nested block —
   * only the block form {% set x %} nests. Omitted, every openTag occurrence nests.
   */
  private collectBlockBody(
    tokens: Token[],
    start: number,
    openTag: string,
    closeTag: string,
    canNest?: (tagContent: string) => boolean,
  ): [Token[], number] {
    const bodyTokens: Token[] = [];
    let i = start + 1;
    let depth = 0;
    while (i < tokens.length) {
      if (tokens[i][0] === "BLOCK") {
        const [tagContent] = stripTag(tokens[i][1]);
        const tag = tagContent.split(/\s+/)[0] || "";
        if (tag === openTag && (canNest ? canNest(tagContent) : true)) {
          depth++;
          bodyTokens.push(tokens[i]);
        } else if (tag === closeTag) {
          if (depth === 0) {
            i++;
            break;
          }
          depth--;
          bodyTokens.push(tokens[i]);
        } else {
          bodyTokens.push(tokens[i]);
        }
      } else {
        bodyTokens.push(tokens[i]);
      }
      i++;
    }
    return [bodyTokens, i];
  }

  private handleCache(tokens: Token[], start: number, context: Record<string, unknown>): [string, number] {
    const [content] = stripTag(tokens[start][1]);
    const m = content.match(/^cache\s+["'](.+?)["']\s*(\d+)?/);
    const cacheKey = m ? m[1] : "default";
    const ttl = m && m[2] ? parseInt(m[2], 10) : 60;

    sweepExpiredCache(this.fragmentCache);

    // Check cache
    const cached = this.fragmentCache.get(cacheKey);
    if (cached) {
      const [htmlContent, expiresAt] = cached;
      if (Date.now() < expiresAt) {
        // Skip to endcache
        let i = start + 1;
        let depth = 0;
        while (i < tokens.length) {
          if (tokens[i][0] === "BLOCK") {
            const [tagContent] = stripTag(tokens[i][1]);
            const tag = tagContent.split(/\s+/)[0] || "";
            if (tag === "cache") depth++;
            else if (tag === "endcache") {
              if (depth === 0) return [htmlContent, i + 1];
              depth--;
            }
          }
          i++;
        }
        return [htmlContent, i];
      }
    }

    // Collect body tokens
    const [bodyTokens, i] = this.collectBlockBody(tokens, start, "cache", "endcache");

    // Render and cache
    const rendered = this.renderTokens([...bodyTokens], context);
    capCache(this.fragmentCache as Map<string, unknown>, TEMPLATE_CACHE_MAX);
    this.fragmentCache.set(cacheKey, [rendered, Date.now() + ttl * 1000]);
    return [rendered, i];
  }

  /**
   * Handle {% live "name" poll N | sse | ws "path" [src "url"] %}...{% endlive %}.
   *
   * Server-rendered live region. The body renders once for first paint, is
   * registered under <name> so GET /__frond/live/<name> (or a liveSource
   * provider) can re-render it, and is wrapped in a marker element that
   * frond.js wires to the chosen transport (poll / sse / ws). Mirrors the
   * Python master's _handle_live and PHP/Ruby handleLive.
   */
  private handleLive(tokens: Token[], start: number, context: Record<string, unknown>): [string, number] {
    const [content] = stripTag(tokens[start][1]);
    const m = content.match(LIVE_RE);
    if (!m) {
      throw new Error('live: expected {% live "name" poll N | sse | ws "path" %}');
    }
    const name = m[1];
    const rest = (m[2] || "").trim();
    const options = this.parseLiveOptions(rest);
    const [bodyTokens, i] = this.collectLiveBody(tokens, start);

    // Register the raw body source so the auto endpoint can re-render it.
    Frond.liveFragments.set(name, tokenSource(bodyTokens));

    const attrs = this.liveAttributes(name, options);

    const firstPaint = this.renderTokens([...bodyTokens], context);
    return [`<div ${attrs.join(" ")}>${firstPaint}</div>`, i];
  }

  private parseLiveOptions(rest: string): { mode: string; src: string | null; interval: number | null; wsPath: string | null } {
    const parts = rest.split(/\s+/).filter(Boolean);
    const mode = parts[0] || "";
    const sourceMatch = rest.match(LIVE_SRC_RE);
    const src = sourceMatch ? sourceMatch[1] : null;
    if (src && /^(?:https?:)?\/\//.test(src)) {
      throw new Error("live: src must be a same-origin path, not an absolute URL");
    }
    if (mode === "poll") {
      if (!parts[1] || !/^\d+$/.test(parts[1])) {
        throw new Error('live: poll requires seconds, e.g. {% live "x" poll 5 %}');
      }
      return { mode, src, interval: parseInt(parts[1], 10), wsPath: null };
    }
    if (mode === "sse") return { mode, src, interval: null, wsPath: null };
    if (mode === "ws") {
      const wsMatch = rest.match(LIVE_WS_RE);
      if (!wsMatch) throw new Error('live: ws requires a path, e.g. {% live "x" ws "/ws/x" %}');
      return { mode, src, interval: null, wsPath: wsMatch[1] };
    }
    throw new Error(`live: unknown transport "${mode}" (use poll N, sse, or ws "path")`);
  }

  private collectLiveBody(tokens: Token[], start: number): [Token[], number] {
    const body: Token[] = [];
    let i = start + 1;
    while (i < tokens.length) {
      if (tokens[i][0] !== "BLOCK") {
        body.push(tokens[i++]);
        continue;
      }
      const [tagContent] = stripTag(tokens[i][1]);
      const tag = tagContent.split(/\s+/)[0] || "";
      if (tag === "live") throw new Error("live: nested live blocks are not supported");
      if (tag === "endlive") return [body, i + 1];
      body.push(tokens[i++]);
    }
    return [body, i];
  }

  private liveAttributes(name: string, options: { mode: string; src: string | null; interval: number | null; wsPath: string | null }): string[] {
    const endpoint = options.src || `/__frond/live/${name}`;
    const attrs = [`data-frond-live="${liveAttr(name)}"`, `id="live-${liveAttr(name)}"`];
    if (options.mode === "poll") {
      attrs.push('data-mode="poll"', `data-interval="${options.interval}"`, `data-src="${liveAttr(endpoint)}"`);
    } else if (options.mode === "sse") {
      attrs.push('data-mode="sse"', `data-src="${liveAttr(endpoint)}"`);
    } else {
      Frond.liveWsPaths.set(name, options.wsPath as string);
      attrs.push('data-mode="ws"', `data-ws="${liveAttr(options.wsPath)}"`);
    }
    return attrs;
  }

  // ── Live-block class API (mirrors Python master + PHP/Ruby facades) ──

  /**
   * Re-render a registered {% live %} fragment by name with fresh data.
   * Returns the rendered HTML, or null if no fragment is registered under that
   * name yet (its page has not rendered). GET /__frond/live/<name> calls this
   * after resolving the provider data.
   */
  static renderLive(name: string, data?: Record<string, unknown>): string | null {
    const source = Frond.liveFragments.get(name);
    if (source === undefined) return null;
    return new Frond().renderString(source, data || {});
  }

  /** Register a data provider for a {% live %} block. Invoked with the live
   * request on every refresh so auth re-applies. Mirrors Python's @live_source. */
  static liveSource(name: string, fn: LiveProvider): void {
    Frond.liveSources.set(name, fn);
  }

  /** The provider registered for a live block, or null. */
  static getLiveSource(name: string): LiveProvider | null {
    return Frond.liveSources.get(name) ?? null;
  }

  /** Whether a live fragment has been registered (its page rendered). */
  static hasLiveFragment(name: string): boolean {
    return Frond.liveFragments.has(name);
  }

  /** The ws path a live block declared (data-ws), or null. */
  static getLiveWsPath(name: string): string | null {
    return Frond.liveWsPaths.get(name) ?? null;
  }

  /**
   * Resolve GET /__frond/live/{name}: run the provider with the live request
   * (auth re-applies), re-render the fragment, and return a pure {status, body}
   * descriptor the route handler applies to the response. 404 for an unknown
   * name / unrendered fragment. Mirrors Python's live_endpoint / PHP respondLive.
   */
  static respondLive(req: LiveRequest, name: string): LiveResponse {
    const provider = Frond.liveSources.get(name);
    if (!Frond.liveFragments.has(name) && provider === undefined) {
      return { status: 404, body: `live block not found: ${name}` };
    }
    let context: Record<string, unknown> = {};
    if (provider !== undefined) {
      const result = provider(req);
      context = result && typeof result === "object" ? result : {};
    }
    const html = Frond.renderLive(name, context);
    if (html === null) {
      return { status: 404, body: `live fragment not registered yet: ${name}` };
    }
    return { status: 200, body: html };
  }

  /** Wire the WebSocket broadcaster used by pushLive. Called once by @tina4/core
   * at server boot (frond is a zero-dep leaf and cannot import core). */
  static setLiveBroadcaster(fn: LiveBroadcaster | null): void {
    Frond.liveBroadcaster = fn;
  }

  /**
   * Re-render the '<name>' live fragment and push it to connected clients.
   * Broadcasts a {type,name,html} envelope over WebSocket to the block's
   * declared data-ws path (else a room named <name>). Returns the rendered
   * HTML, or null if the fragment is not registered. Mirrors Python push_live
   * / PHP pushLive. The broadcast is best-effort — a missing/failed broadcaster
   * never throws into the caller.
   */
  static pushLive(name: string, data?: Record<string, unknown>): string | null {
    const html = Frond.renderLive(name, data);
    if (html === null) return null;

    if (Frond.liveBroadcaster) {
      try {
        const envelope = JSON.stringify({ type: "live", name, html });
        Frond.liveBroadcaster(Frond.getLiveWsPath(name), name, envelope);
      } catch {
        // best-effort — never let a broadcast failure escape pushLive
      }
    }
    return html;
  }

  /**
   * {% set name %}...{% endset %} -- render the body and bind it.
   *
   * Emits nothing itself. The captured value is a SafeString because it is
   * template output that has already been escaped on the way in; re-escaping it
   * at {{ name }} would double-encode every entity. Twig and Jinja2 both mark the
   * capture safe. Returns the index just past {% endset %}.
   */
  private handleSetBlock(tokens: Token[], start: number, context: Record<string, unknown>): number {
    const [content] = stripTag(tokens[start][1]);
    const name = (content.split(/\s+/)[1] || "").trim();

    const [bodyTokens, i] = this.collectBlockBody(
      tokens, start, "set", "endset",
      (tagContent) => !tagContent.includes("="),
    );

    if (name) {
      context[name] = new SafeString(this.renderTokens([...bodyTokens], context));
    }
    return i;
  }

  private handleSpaceless(tokens: Token[], start: number, context: Record<string, unknown>): [string, number] {
    const [bodyTokens, i] = this.collectBlockBody(tokens, start, "spaceless", "endspaceless");

    let rendered = this.renderTokens([...bodyTokens], context);
    rendered = rendered.replace(/>\s+</g, "><");
    return [rendered, i];
  }

  private handleAutoescape(tokens: Token[], start: number, context: Record<string, unknown>): [string, number] {
    const [content] = stripTag(tokens[start][1]);
    const modeMatch = content.match(/^autoescape\s+(false|true)/);
    const autoEscapeOn = !(modeMatch && modeMatch[1] === "false");

    const [bodyTokens, i] = this.collectBlockBody(tokens, start, "autoescape", "endautoescape");

    if (!autoEscapeOn) {
      const oldAutoEscape = this._autoEscape;
      this._autoEscape = false;
      const rendered = this.renderTokens([...bodyTokens], context);
      this._autoEscape = oldAutoEscape;
      return [rendered, i];
    }

    return [this.renderTokens([...bodyTokens], context), i];
  }
}
