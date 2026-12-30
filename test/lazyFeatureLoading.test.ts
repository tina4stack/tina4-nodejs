/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Node's half of the four-framework "unused features do not load" contract.
 * Run with: npx tsx test/lazyFeatureLoading.test.ts
 *
 * THE CONSTRAINT, STATED HONESTLY. Node is the one framework that cannot express
 * a transparent lazy barrel. Python defers through a PEP 562 module __getattr__,
 * Ruby through Module#autoload, PHP through PSR-4 (lazy by definition). All three
 * intercept the FIRST reference to a name. ECMAScript has no such hook: a static
 * re-export
 *
 *     export { Queue } from "./queue.js";
 *
 * is evaluated when the module graph is instantiated, before any user code runs.
 * A Proxy cannot back named ESM exports, and the packages are "type": "module",
 * so there is no CJS escape hatch either. This is a language guarantee, not an
 * oversight, and no amount of restructuring inside index.ts changes it.
 *
 * WHAT NODE HAS INSTEAD is the package split -- @tina4/core, @tina4/orm,
 * @tina4/swagger, @tina4/frond -- so granularity exists at package granularity
 * rather than per-symbol.
 *
 * WHERE THAT SPLIT ACTUALLY DELIVERS (measured by walking the real static import
 * graph, macOS, Node 24):
 *
 *     @tina4/core    barrel     64 modules   33,969 LOC   <- all eager, by spec
 *     @tina4/orm     barrel     86 modules   45,376 LOC   <- pulls core + its own
 *     @tina4/swagger barrel     89 modules   45,983 LOC   <- pulls core + its own
 *     @tina4/frond   barrel      2 modules    2,957 LOC   <- genuinely standalone
 *
 * So the split delivers for frond and NOT for orm/swagger: importing either of
 * those costs strictly more than importing core. An app that wants only the queue
 * needs 6 modules / 3,039 LOC of real dependency but pays for all 64. Every
 * package's `exports` map declares only ".", so a consumer cannot reach
 * @tina4/core/queue to avoid it -- Node's own resolution refuses the subpath.
 *
 * These tests therefore assert what is TRUE rather than the tidier claim:
 *   - frond's independence is real, so lock it in;
 *   - the core barrel's breadth is a spec consequence, so pin it against
 *     silent growth instead of pretending it is lazy.
 *
 * Reads the REAL source tree off disk -- no mocks, no fixtures.
 *
 * Parity: Python tests/test_lazy_feature_loading.py, Ruby
 * spec/lazy_feature_loading_spec.rb, PHP tests/LazyFeatureLoadingTest.php.
 */
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname, normalize } from "node:path";
import { exitOnceDrained } from "../packages/core/src/server.ts";

const __dirname = import.meta.dirname;
const PKGS = join(__dirname, "..", "packages");

let pass = 0;
let fail = 0;

function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    pass += 1;
    console.log(`  \x1b[32m+\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m-\x1b[0m ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

/** Every local module reachable from an entry point by static import/export. */
function importGraph(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  // Matches `import ... from "x"`, `export ... from "x"`, and bare `import "x"`.
  const specRe = /(?:^|\n)\s*(?:import|export)[^'"\n]*?from\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']/g;

  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);

    let src: string;
    try {
      src = readFileSync(file, "utf-8");
    } catch {
      continue;
    }

    specRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = specRe.exec(src)) !== null) {
      const spec = m[1] ?? m[2];
      // Only local edges count. A package or node: builtin is not part of the
      // framework's own eager graph.
      if (!spec || !spec.startsWith(".")) continue;
      const base = normalize(join(dirname(file), spec));
      // TS source is imported with a .js extension (Node16 resolution).
      const candidates = [base.replace(/\.js$/, ".ts"), `${base}.ts`, base];
      const hit = candidates.find((c) => existsSync(c) && statSync(c).isFile());
      if (hit && !seen.has(hit)) stack.push(hit);
    }
  }
  return seen;
}

const coreBarrel = join(PKGS, "core", "src", "index.ts");
const frondBarrel = join(PKGS, "frond", "src", "index.ts");

assert("core barrel exists", existsSync(coreBarrel), coreBarrel);
assert("frond barrel exists", existsSync(frondBarrel), frondBarrel);

// ── @tina4/frond is genuinely standalone ────────────────────────────────────
// This is the one place Node's package split delivers real granularity: an app
// that only renders templates pays for frond and nothing else. If frond ever
// imports core, that win silently disappears -- so assert it directly.
const frondGraph = importGraph(frondBarrel);
const frondPullsCore = [...frondGraph].some((f) => f.includes(`${PKGS}/core/`));
assert(
  "@tina4/frond does not pull in @tina4/core",
  !frondPullsCore,
  "frond stopped being standalone -- the only real granularity win in Node is gone",
);
assert(
  "@tina4/frond stays small (< 10 modules)",
  frondGraph.size < 10,
  `${frondGraph.size} modules`,
);

// ── The core barrel is eager: pin its breadth ───────────────────────────────
// Because ESM re-exports cannot be deferred, every module here is loaded by any
// `import { anything } from "@tina4/core"`. A ceiling is the only defence: it
// does not make the barrel lazy, it stops it quietly getting worse.
const coreGraph = importGraph(coreBarrel);
const CORE_MODULE_CEILING = 103; // 103 for 3.13.174 with orm/src/adapters/mssqlTls.ts (GHSA-pxg2-vrqj-66mv: the ONE SQL Server TLS rule - encrypt by default, the URL's encrypt / trustServerCertificate honoured, one warning per unchecked host; ~60 lines, imports only logger.ts, already in the graph, and node:net). The database session handler builds its connection target with it in a synchronous constructor and the connection itself opens in a worker built from a code string, so it cannot be deferred; it is reached eagerly through sessionHandlers/databaseHandler, like urlRedaction.ts. Measured 102 -> 103 on top of v3. 102 for 3.13.171 with readiness.ts (ADR-0046: the readiness check registry - register/unregister/list, one deadline for every check; ~210 lines, imports nothing, state on globalThis so @tina4/orm's database check shares it). health.ts answers /ready on every server and the ORM registers into it, so it is legitimately eager. Measured 101 -> 102 on top of ADR-0048's corsConfig.ts. 101 for 3.13.171 with corsConfig.ts (ADR-0048: the six TINA4_CORS_* settings read and validated once at startup - CorsConfigError, readCorsConfig; ~150 lines, zero imports; split out of middleware.ts, which the barrel already loads and which needs it at startServer(), so it is legitimately eager). Measured 100 -> 101 on top of the ADR-0047 shutdown modules. 100 for 3.13.171 with the ADR-0047 shutdown lifecycle: shutdownBudget.ts (the TINA4_SHUTDOWN_TIMEOUT budget split and ShutdownConfigError; no imports), shutdownLifecycle.ts (the six states, the deadlines and the lifecycle log lines; imports logger.ts and shutdownBudget.ts) and shutdown.ts (the coordinator, LIFO onShutdown hooks and the framework closeables; imports shutdownLifecycle.ts). startServer() validates the budget and owns the signals through them on every boot, so they are legitimately eager; three files only because one would break the metrics function limit. Measured 97 -> 100. 97 for 3.13.171 with csrfCookie.ts (ADR-0119: the signed tina4_csrf cookie a form token binds to for a visitor with no session, the per-request cookie state and the no-store/Set-Cookie response stage; ~200 lines, imports only node:async_hooks/crypto/http types plus trustedProxy.ts, already in the graph). The CSRF middleware, the response cache and the dispatch prologue all call it on every request, so it is legitimately eager. Measured 96 -> 97. 96 for 3.13.171 with the ADR-0050 response split (response.ts was its single largest offender): responseJson.ts (the strict response JSON normaliser - ResponseSerializationError, toResponseData/toResponseJson; zero imports; response.ts and the ORM toJson() both use it, and a leaf of its own lets @tina4/orm reach it without the response builder), responseState.ts (the builder state and the one commit the dispatch finaliser runs) and responseStreaming.ts (file() confinement/open/stream and the stream() pump). Every response loads all three, so they are legitimately eager; each is metrics-clean, and response.ts fell from 6 offenders to 4. Measured 93 -> 96. 93 for 3.13.170 with rateLimitPolicy.ts (the rate-limit policy read once at startup - TINA4_RATE_LIMIT / TINA4_RATE_WINDOW checks, the off switch, the never-counted health/readiness paths; ~100 lines, imports only logger.ts, already in the graph; split out of rateLimiter.ts, which the barrel already loads, so it is legitimately eager). 92 with urlRedaction.ts + connectionUrl.ts (GHSA-h2mr-m3v3-cq8c: the ONE connection-URL redaction rule, and the ONE userinfo splitter, shared by core - mqtt, the AMQP queue, the backplane, the boot log, the dev admin - and @tina4/orm; two leaves (~220 + ~230 lines) so each stays under the metrics function/complexity limits, connectionUrl imports only urlRedaction, which imports nothing; reached eagerly through sessionHandlers/databaseHandler -> orm databaseUrl.ts; measured 90 -> 92). 90 with batchSpawn.ts (Windows: run npm/npx/tina4.cmd through cmd.exe with BatBadBut-safe double caret escaping; ~130 lines, zero-dep, imports only node:child_process/fs/path - devAdmin.ts and mcp.ts call it synchronously, so it is legitimately eager). 89 for 3.13.158 with tcp.ts (ADR-0102: the raw TCP service primitive - in-process listener + connection registry, exported from the barrel so apps call tcpService(); imports only node:net plus modules already in the graph, legitimately eager). 88 with slashTrim.ts (the ReDoS-safe trailing/leading-slash trim shared by the router route-match, server pathname, api/mcp/aiClient/devAdmin base-URL normalisers; ~35 lines, zero-dep, no imports - every one of those eager modules uses it). measured 79 through 3.13.137; 80 with optionalPackage.ts (ADR-0067: ~40 lines, no imports, the one "npm install <driver>" error every optional-peer path shares); 81 with transport.ts (ADR-0068: the node:http wrapper every listener uses - rejection shape, header cap, timeouts, refused-upload close; ~330 lines, imports only modules already in the graph); 83 for 3.13.139 with ssrf.ts (ADR-0084: outbound SSRF guard the Api client + Web Push both call - private/internal address refusal, ~220 lines) and ssoIdentity.ts (ADR-0079: the identity-token predicate the auth gates + SSO share, ~20 lines); 86 with the round-2 dedup shared homes - etag.ts (the RFC 7232 weak If-None-Match matcher shared by static.ts + the compression interceptor, ~24 lines), upstreamResponse.ts (the JSON-or-text proxy relay shared by dev-admin + feedback, ~31 lines) and sessionHandlers/respSessionHandler.ts (the RESP store logic shared by the Redis + Valkey handlers, ~94 lines). Each REPLACES duplicated inline code; net LOC fell (duplicate_lines 608 -> 503). Raise deliberately, with a fresh measurement, only when new features are added to the barrel. 87 for 3.13.142 with csp.ts (ADR-0088: the per-response CSP nonce the strict default Content-Security-Policy needs - mint/inject/stamp + the de-inline helpers; ~138 lines, zero-dep, imports only node:crypto plus modules already in the graph). Every HTML response passes through it, so it is legitimately eager, not lazy-loadable
assert(
  `core barrel eager graph within ceiling (${coreGraph.size} <= ${CORE_MODULE_CEILING})`,
  coreGraph.size <= CORE_MODULE_CEILING,
  `${coreGraph.size} modules are now loaded by ANY import from @tina4/core. ` +
    `Every one is eager (static ESM re-exports cannot be deferred), so this is ` +
    `the real cost of importing the package. Either drop the new module from the ` +
    `barrel and let apps reach it another way, or raise the ceiling deliberately ` +
    `with a measurement in the commit message.`,
);
assert(
  "core barrel graph is non-trivial (the walker actually resolved edges)",
  coreGraph.size > 20,
  `${coreGraph.size} -- suspiciously small; the import-graph walker probably ` +
    `failed to resolve .js -> .ts and is measuring nothing`,
);

// Zero-dependency-at-import guard. The module COUNT above is a source-hygiene
// signal; THIS is the real invariant behind "optional features must not burden
// every import": nothing in the eager barrel graph may statically import a
// THIRD-PARTY package. node: builtins and relative modules are free; the
// package's own name (tina4-nodejs) appears only inside ai.ts's generated
// skill-content strings, never as a real dependency, so it is allow-listed.
// The genuinely heavy collaborators (DB drivers, brokers, backends) are already
// reached with dynamic import(), which is NOT a static edge and so never lands
// here. A feature that adds a heavy EAGER npm import -- an AI SDK, a broker
// client -- would load for every `import ... from "@tina4/core"`; defer it with
// dynamic import() inside the code path that needs it. This is what the other
// three frameworks get for free (Python __getattr__ lazy, PHP/Ruby autoload).
const ALLOWED_BARE = new Set(["tina4-nodejs"]);
const bareSpecRe =
  /(?:^|\n)\s*(?:import|export)[^'"\n]*?from\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']/g;
const eagerThirdParty = new Map<string, string>(); // specifier -> first file
for (const file of coreGraph) {
  let src: string;
  try {
    src = readFileSync(file, "utf-8");
  } catch {
    continue;
  }
  bareSpecRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = bareSpecRe.exec(src)) !== null) {
    const spec = m[1] ?? m[2];
    if (!spec || spec.startsWith(".") || spec.startsWith("node:")) continue;
    if (ALLOWED_BARE.has(spec)) continue;
    if (!eagerThirdParty.has(spec)) eagerThirdParty.set(spec, file.replace(`${PKGS}/`, ""));
  }
}
assert(
  "the eager core barrel imports no third-party runtime dependency (zero-dep)",
  eagerThirdParty.size === 0,
  eagerThirdParty.size
    ? `eager third-party import(s) in the barrel graph: ` +
        [...eagerThirdParty].map(([s, f]) => `"${s}" (${f})`).join(", ") +
        ` -- move it behind a dynamic import() so it loads only when used`
    : "",
);

// ── The eager-by-spec shape is real, not assumed ────────────────────────────
// If the barrel ever switched to dynamic import() the constraint would be gone
// and this whole file should be rewritten -- so prove the static form is what
// ships today rather than taking the comment above on trust.
const barrelSrc = readFileSync(coreBarrel, "utf-8");
const staticReExports = (barrelSrc.match(/^export \{[^}]*\} from /gm) ?? []).length;
assert(
  "core barrel uses static re-exports (the eager-by-spec case)",
  staticReExports > 20,
  `${staticReExports} static re-exports found`,
);

// ── Optional subsystems really are a small slice of what gets loaded ────────
// Documents the size of the gap: this is the cost the other three frameworks
// avoid and Node currently cannot.
for (const sub of ["queue", "graphql", "wsdl", "mqtt"]) {
  const file = join(PKGS, "core", "src", `${sub}.ts`);
  if (!existsSync(file)) continue;
  const own = importGraph(file);
  assert(
    `./${sub}.ts needs far less than the barrel (${own.size} vs ${coreGraph.size})`,
    own.size < coreGraph.size / 2,
    `${own.size} modules`,
  );
}

console.log(
  `\n  Results: \x1b[32m${pass} passed\x1b[0m, \x1b[31m${fail} failed\x1b[0m`,
);
exitOnceDrained(fail > 0 ? 1 : 0);
