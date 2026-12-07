# Task: Per-route request body limit (`maxBodySize`) - ADR-0121 Node port

**Outcome:** an app keeps `TINA4_MAX_UPLOAD_SIZE` small and raises (or lowers) the body cap
per route. The route is found from the request head the way the dispatcher finds it, so a
declared length over the route's cap is refused before a body byte is read and a chunked
body is counted against it. Origin: tina4-python#360; decision: ADR-0121
(tina4stack/tina4-documentation#249); contract: `http_hardening_contract.json` v2,
invariant `route-body-limit`.

## Scope
- [x] `RouteRef.maxBodySize(n)` (every chain: top-level, static `Router.*`, groups, `any()`, the live router)
- [x] `RouteDefinition.maxBodySize` (raw `addRoute()`), carried through `getRoutes()` so startServer's copy keeps it
- [x] File-based routes: `export const maxBodySize = n;` beside `noAuth`
- [x] Validation at registration: TypeError (wrong type) / RangeError (negative, fraction, NaN, Infinity, unsafe)
- [x] `router.bodyLimit(method, rawPath)` on `match()`
- [x] One `requestTarget()` feeds `req.rawPath` and the transport's head lookup
- [x] Transport head check (declared length) and `parseBody()` (declared + running count) use the route cap
- [x] Every listener: main port, loopback sibling, AI port, cluster worker
- [x] 413 wording names `the route's max_body_size`
- [x] Docs: CLAUDE.md route chain list + ADR-0121 s8 note, llms.txt

## Parity
| Feature            | Python | PHP | Ruby | Node |
|--------------------|--------|-----|------|------|
| per-route body cap | ✅ #360 | ❌  | ❌   | ✅ this task |

## Tests (test/routeBodyLimit.test.ts - real startServer children, raw loopback sockets, no mocks)
- [x] the 10 contract cases on each of the 4 listeners (40)
- [x] applied before the auth gate (s8) on each listener (4)
- [x] invalid limits refused on the chain / raw definition / file route (boot stops)
- [x] mutation-proven (see the PR's table)

## Bugs
- [x] CLAUDE.md showed `.cache(60)`; `RouteRef.cache()` takes no argument - corrected in the same edit

## Commits
- 4ab2d309  router: let a route set its own request body limit

## Status: In Progress
