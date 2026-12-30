# Changelog

Tina4 keeps ONE version across all four frameworks (Python, PHP, Ruby, Node.js), so a version
number means the same thing everywhere.

**The authoritative release notes for every shipped version live in the documentation:**
https://tina4.com/nodejs/36-releases

## Unreleased

### Added

- **`gql.registerRoute(path?)` serves the GraphQL engine over HTTP**, the same route tina4-php's `register()`, tina4-ruby's `register_route` and tina4-python's `register_route` serve. It registers a public `POST /graphql` (the path argument, else `TINA4_GRAPHQL_ENDPOINT`, else `/graphql`), takes `{"query", "variables"}` and answers with the `{data, errors}` envelope `execute()` returns. Resolvers get the request as `context.request`. The request's media type must be exactly `application/json` (any case, parameters allowed); anything else gets 415. With `TINA4_CSRF=true` the route is still behind the CSRF check. It returns the `RouteRef`, so `.secure()` requires a token.

### Security

- **If you serve GraphQL from a route you wrote yourself, switch to `gql.registerRoute()`.** The route our docs and skills showed (a POST route opened with `.noAuth()` or `noAuth: true`) accepted a request sent in a way a browser allows from another site, so another site could run a mutation as your visitor. The built-in route accepts only `application/json`, which a browser cannot send to another site without asking it first, and it stays behind the CSRF check. The docs and the skills now use it. A client that posts GraphQL with any other content type must send `application/json`.
- **`.secure()` after `.noAuth()` now requires a token.** `post(path, h).noAuth().secure()` left the route public: the `.secure()` was ignored. The last of the two now wins, as in tina4-python, so that route requires a token and `.secure().noAuth()` stays public.
- **MySQL needs mysql2 3.26 or later.** mysql2 3.24.6 and earlier escaped a quote as `\'` whatever the server's SQL mode was (GHSA-f763-mv98-7rv9). On a server with `NO_BACKSLASH_ESCAPES` in its `sql_mode`, a value bound to an ordinary `?` could end the string and run as SQL. The adapter's peer range is now `^3.26.0`.
- **MySQL connects over TLS when the server offers it**, and in plaintext only when it doesn't, as Python does. The certificate isn't checked. mysql2 3.26 won't fetch the server's RSA key over plaintext, so a MySQL 8 `caching_sha2_password` login needs TLS; Tina4 never turns that fetch back on.
- **The database session store on SQL Server encrypts its connection.** It opened its own connection with `encrypt: false`, so its login and the session rows crossed the network in clear text, even after the MSSQL adapter was fixed in 3.13.173. It now follows the adapter's rule: encrypted unless the URL says `?encrypt=false`, and `?trustServerCertificate=` is honoured.
- **A GraphQL query gets only the fields its type declares.** Nothing checked a selected field against its type. An ORM record holds every column its row has, so a resolver returning `Model.findById(...)` handed over any column a client named, a password hash the type leaves out included, and a field asked for with no selection set was sent whole: `{ users }` on `db.fetch(...)` sent every column. A field the type does not declare is now refused with `Cannot query field "x" on type "T".`, and an object-typed field with no selection set is refused with `Field "x" of type "T" must have a selection of subfields.` Both are the GraphQL spec's rules, and both run before any resolver. A query that relied on either now gets an error instead of data: declare the field on the type. A type the schema does not declare is not checked.

### Fixed

- **A memcached ttl over 30 days lasts exactly that long, whatever the server's clock says.** Past 30 days memcached reads the expiry as a moment on its own clock, and Tina4 worked that moment out from the app's clock. memcached's clock drifts from the wall clock (3s behind on a CI runner, two minutes on Docker Desktop), so every long cache entry and session lived longer or shorter by the drift: a server a day behind kept a 60-day entry for 61 days. The cache backend and the session handler now read the server's own time (`stats`) and stamp the expiry from that. A ttl of 30 days or less is unchanged and costs nothing; a longer one costs one `stats` round trip per write. A proxy that answers `stats` without a time falls back to the app's clock.
- A GraphQL resolver that returns `db.fetch(...)` gets the selected fields of each row, as a list. The result came back as one empty object.
- **A `boolean` field reads back as `true` or `false` on every engine.** SQLite, MySQL and Firebird store a boolean as an integer, and every ORM read (`findById`, `where`, `all`, `selectOne`, `toDict`, `toJson`) handed back `1` and `0`, so `lamp.lit === true` never held and JSON sent `0` where Python sends `false`. A NULL still reads as `null`, and an `integer` field is untouched. The constructor reads `1` as `true` too, as Python's does.
- **A streamed (SSE) response lets go of a client that has left.** A source that produced faster than the client read was waiting for the socket to drain when the client went, and a closed socket never drains: the stream, its source and its heartbeat timer hung on for the life of the process. A source idle on its own wait was pulled again after its client had gone. Every wait in the stream is now raced against the response closing, so the stream ends at once and the source is closed. A source parked on its own `await` is closed the moment that await settles: JavaScript cannot interrupt an await.
- A client leaving a stream is logged at DEBUG as `SSE/stream client disconnected`, the level and message tina4-python uses. A reset connection (ECONNRESET, WinError 10054) is the same leave. A source that raises is still an ERROR `SSE/stream source error`.
- **A route a discovered file registers is served.** `Router.get()`, `get()`, `Router.post(...).noAuth()` or `Router.group()` inside a file Tina4 discovers, such as `src/routes/hello/get.ts`, added the route after `startServer()` had already copied the router it serves from, so the route answered 404. Discovery now picks up every route a file registers as it loads, the way a decorator in a discovered Python file is served, and `tina4nodejs routes` and the dev reload list it too. A discovered file may now hold only `Router` calls, with no default export, and no longer warns. Discovery still loads only files named after a method (`get.ts`, `post.ts`, ...). A file like `src/routes/hello.ts` still has to be imported before `startServer()`.
- The consumer `tina4nodejs generate queue` writes stops when its service stops. It looped over `queue.consume()`, which never ends and never looks at the context, so after `ServiceRunner.stop()` it went on taking jobs. It now takes one job at a time with `pop()` and returns once `context.running` is false, within about 100 ms when the queue is idle. Existing consumer files are not rewritten: generate a new one or copy the loop across.
- **A pattern has to match the whole value.** `Validator.regex()` and an ORM field's `pattern` used `RegExp.test`, which finds a match anywhere: `"[0-9]{4}"` took `"x1234abc"` and `"a|b"` took `"ab"`. Now the whole value must match, from the first character to the last, and a `RegExp` keeps its flags (`i`, `m`, `s`, `u`, `v`); `g` and `y` are dropped, so a reused pattern answers the same on every call. Python matched from the start only; all four answer the same now.

### Upgrading

- Run `npm install mysql2@latest`. npm reports a conflict while an older mysql2 is pinned.
- A MySQL server without TLS still works with `mysql_native_password`. A `caching_sha2_password` account on it is refused, unless the server has already cached that login, until the server has TLS. Python does the same.
- Code that compared a boolean field to `1` or `0` (`lamp.lit === 1`) now gets `false` every time. Compare to `true` and `false`, or just test the value.
- A pattern that relied on matching a part of the value now refuses the rest. To keep the old answer, say so in the pattern: `"abc.*"` for "starts with", `".*abc.*"` for "contains". A value of several lines needs the `s` flag for `.*` to cross a line break: `/.*abc.*/s`.
- Swagger publishes an ORM field's `pattern` as `^(?:pattern)$`: `pattern: "a|b"` reads `"pattern": "^(?:a|b)$"` in the model schema, so a client that validates against the OpenAPI document checks the whole value too. A client or snapshot that compares the pattern text sees the new string.

## 3.13.173 - 2026-12-21

### Security

- **What a block prints is text, never template code.** In a template with `{% extends %}` the output of every block was rendered a second time, so a visitor's text holding `{{ ... }}` ran as a template and could read everything the page was given. A block is rendered once now, and its output goes into the page as it is. If you update for one thing, update for this.
- **`limit` and `offset` take only whole numbers.** `Model.cached`, `hasMany` and the PostgreSQL, MySQL, SQL Server and Firebird adapters wrote them into the SQL text as given, so an app that passed a query-string value on could be made to run SQL. A string of digits still works; anything else throws a `TypeError` before any SQL is built. GraphQL already refused such values.
- **Mail refuses a line break in an address, a header name or value, the reply-to, the subject, the from name or an attachment name.** These values were written into the message and the SMTP conversation as given, so one taken from a contact form could add headers or recipients, or send a message of its own. The send returns a failure naming the field, before it connects. A header value may still be folded: a line break, then a space or tab, then more text.
- `RequestLogger` escapes control characters in the path. A URL holding `%0A` could add a line of its own to the log.
- **SQL Server connections are encrypted by default.** The adapter told the server it could not encrypt, so the login and its password crossed the network in clear text. The server's certificate is accepted without being checked, and the log says so once per host.
- **A logout can no longer be undone.** A request that was saving the session when another one logged out wrote the deleted session back, so a copied cookie stayed signed in. A save now writes a stored session only while the store still holds it, on every store.
- **Login guards you copied from our docs need one more check.** The guards in the documentation accepted any valid token, and the form token a public page carries is one, so a visitor could pass them. The docs and the skills now check `isIdentityPayload(payload)`. The built-in guards always refused it.

### Fixed

- `{% raw %}` text stays raw when an extending template comes from the cache and when a live region refreshes. A block inside a `{% live %}` region refreshes with fresh data; it used to stay as it was first shown.

### Upgrading

- A page that printed template code from its data through a block, on purpose, prints it as text now. Render such text with `renderString` yourself, and only when you wrote it.
- A `{% block %}` written inside a `{{ }}` or `{% %}` tag is an error.
- Log out with `destroy()`. Our examples used `clear`, which empties the session and leaves it alive.
- A session handler of your own works as before. Give it `update(id, data, ttl)`, which writes only a session that is still stored and answers whether it did, and a logout holds there too.
- `mssql://...?encrypt=false`, or `options: { encrypt: false }`, turns encryption off again, for a server too old for TLS 1.2.
- `?trustServerCertificate=false` also checks the certificate. `=true` accepts it without the warning.
- If you wrote your own login guard with `validToken()`, add the `isIdentityPayload` check.

## 3.13.172 - 2026-12-18

### Breaking: a middleware class without a hook stops the boot (ADR-0123)

- A middleware class with no static `before*` or `after*` hook was accepted and never ran, so a guard with a misnamed hook let every request through: a hook that is not `static` is not called. The app now refuses to start with `MiddlewareConfigError`, naming the class, the route it is on and the methods it has. A class attached after the boot refuses its requests with a logged 500 instead of letting them through.
- **Upgrading:** if the boot stops, give the class a hook such as `beforeCheck`, or remove it. If it was meant to guard a route, that route has been open: check what was reachable.

### Fixed

- An `after*` hook that returns the `[req, res]` pair keeps the response again, as it did up to 3.13.170, and logs a warning once per hook. 3.13.171 answered 500, which took down every page of an app with one such global hook. `undefined`, or a Response to replace it, is still the form to write. A pair carrying a different response stays a logged 500.

## 3.13.171 - 2026-12-17

### Breaking: middleware hooks answer from one table (ADR-0045)

- **An `after*` hook that returns the `[req, res]` pair now answers 500.** It returns `undefined` to keep the response, or a Response to replace it. Anything else, the pair and `false` included, is logged as `middleware protocol error` and the request gets a 500. When the hook is global that is every routed page, health checks you route yourself included. Up to 3.13.170 the pair was accepted, and 3.13.172 accepts it again.
- **Upgrading:** in every `after*` hook, change `return [req, res];` to `return;`. Changes the hook made to the response are kept.
- `before*` hooks still accept the pair. Returning something outside their table (`true`, a string, a pair carrying a different response) is now a logged 500 as well, instead of carrying on.

### Security updates: driver ranges

- **`mongodb` is now `^7.9.0`** (it was `^6.0.0`), as the optional peer and in `@tina4/orm`. Security update: GHSA-qmhq-mh7j-xr7c, GHSA-c5cf-gf4q-92vj, GHSA-77w5-j825-v4qm.
  **Migrate:** an app on mongodb 6 runs `npm install mongodb@7`. Driver 7 needs Node 20.19 or later, and Tina4 already needs 22. Tina4's Mongo code (the ORM adapter, the queue backend, the session handler, the cache and DocStore) uses none of what driver 7 removed.
- **`tedious` is now `^20.4.4`** (it was `^19.2.1 || ^20.4.4`). Security update: GHSA-2mw9-3rwf-qwcg.
  **Migrate:** an app pinned to tedious 19 moves to 20 (`npm install tedious@20`). tedious 20 needs Node 22 or later, which Tina4 already requires.

### `.cache()` really caches

- `.cache()` on a route set a flag nothing read, so the route was never cached unless `responseCache` was also listed as middleware. Now `.cache()` puts the route behind the response cache with no middleware listed, for every route the ref holds (`any()` and group routes included). `.cache(ttl)` takes an optional TTL in seconds; with none it is `TINA4_CACHE_TTL` (default 60). It is the same `responseCache` with the same rules (no-store, RFC 9111 freshness, per-credential entries, never a page with a cookie-bound form token). A route that also lists `responseCache` runs it once.
- X-Cache-TTL now reports the lifetime a stored response was cached for on a MISS and the seconds left on a HIT (it was the configured TTL); a response the cache does not store carries no X-Cache headers.
- Upgrading: a route marked `.cache()` that relied on the declaration doing nothing will now serve cached responses for its TTL. Remove `.cache()` from any route whose GET response must be fresh on every request.

### Breaking: rate limiting settled (ADR-0049)

Node was the one port that limited every app by default. It no longer does: rate limiting is off until `TINA4_RATE_LIMIT` turns it on, the same in all four frameworks. What it does once on, and what it accepts, changed too.

- **Off by default.** `startServer()` no longer registers a limiter unless `TINA4_RATE_LIMIT` turns it on; with it unset nothing is refused with 429 and no response carries an `X-RateLimit-*` header. Before, every app was limited at 100 requests per 60 seconds per client address, health probes aside.
  **Migrate:** Node no longer rate-limits unless you ask. To keep the old behaviour set TINA4_RATE_LIMIT=100 in .env (100 per 60 seconds, the old default), or TINA4_RATE_LIMIT=true for the new default of 240 per 60 seconds.
- **A token bucket replaces the sliding window.** The limit is the burst and tokens come back at limit/window a second, so a client that used its quota gets one request back every window/limit seconds instead of all of them at the end of the window. A refused request takes no token.
- **`TINA4_RATE_LIMIT=true` (or `on`, `yes`) turns it on at 240 per 60 seconds**; a positive whole number is still the limit. `TINA4_RATE_WINDOW` accepts decimals (`0.5`) and is checked even while the limiter is off.
  **Migrate:** a window that is not a plain decimal (`1e2`, `.5`) now stops startup naming `TINA4_RATE_WINDOW`; write it out (`100`, `0.5`).
- **`X-RateLimit-Reset` is the Unix time the bucket is full again** (it was the end of the oldest request's window), and `X-RateLimit-Remaining` is the whole tokens left. Both are written last, so a route that sets an `X-RateLimit-*` header no longer changes what goes on the wire.
- **The 429 body is `{"error":"Too Many Requests","status":429,"retry_after":N}`** with `Retry-After: N`, `Cache-Control: no-store`, the security headers and CORS for an allowed origin, and no body for HEAD. `rateLimiter()` and `RateLimiterMiddleware` sent `{"error":"Too Many Requests","statusCode":429,"message":"Rate limit exceeded. Try again in N seconds."}`, and `RateLimiter.apply()` sent `{"error":"Too Many Requests","retryAfter":N}`.
  **Migrate:** a client that read `statusCode`, `message` or `retryAfter` from the 429 reads `status` and `retry_after`, or the `Retry-After` header.
- **`TINA4_TRUSTED_PROXIES` is validated at startup.** A malformed entry (an empty member, a port, brackets, a zone id, a hostname, a zero-padded octet, a bad prefix) stopped being skipped with a log line: `startServer()` now refuses to start, naming it. A JSON array (`["10.0.0.0/8", "fd00::/8"]`) is accepted too, and an entry with host bits set names its network (`10.0.0.5/8` is `10.0.0.0/8`). Changed to an invalid value after boot, it trusts no proxy and says so once.
  **Migrate:** fix the entry the error names.
- **A malformed `X-Forwarded-For` from a trusted proxy is ignored as a whole** and the proxy's own address is the client (`req.ip` and the limiter's key, one resolver); when every hop is a trusted proxy the leftmost one is the client (it was the proxy), a list in `X-Real-IP` is ignored, and every address is canonical (IPv6 compressed lower case, IPv4-mapped unmapped). Before, the malformed text itself could become the client address.
  **Migrate:** code that compared `req.ip` with a hand-written IPv6 or `::ffff:` form compares with the canonical one (`2001:db8::1`, `203.0.113.9`).
- **New `TINA4_RATE_LIMIT_URL`**: `memory://` (default) or `redis://` / `valkey://` (`[[user]:password@]host[:port][/db][?prefix=name]`) to share one quota between workers, through one atomic Lua script on Tina4's own RESP client (no driver). With limiting on, `memory://` and more than one worker (the production cluster, or `WEB_CONCURRENCY` above 1) stops startup, and so does a Redis that does not answer. An outage after startup lets requests through, logs one error a minute and sets `isRateLimitDegraded()` until Redis answers again; it never falls back to memory.
  **Migrate:** an app that turns limiting on under `TINA4_PRODUCTION=true` on a multi-core host sets `TINA4_RATE_LIMIT_URL=redis://...`; before, each cluster worker counted on its own and the quota was multiplied by the worker count.
- **One coordinator per process.** The dispatcher, `RateLimiterMiddleware`, `rateLimiter()` and `new RateLimiter()` without numbers share one set of buckets and never count one request twice; `rateLimiter({ limit, windowSeconds })` and `new RateLimiter({ limit, windowSeconds })` remain a route's own limit.
  **Migrate:** `RateLimiter.check()`, `RateLimiter.reset()` and `RateLimiterMiddleware.check()` return promises (`await` them), and `RateLimiterMiddleware.check()` now takes a token (it only looked before); `loadRateLimitPolicy()` returns a promise. `RateLimiter.resetWarnings()` is gone (use `resetRateLimitPolicy()`), as are the `slidingWindowHit`, `sweepExpired` and `sweepIntervalMs` helpers; the `cleanupIntervalMs` option is ignored, because refilled buckets are swept at most once a window.

### A swallowed Redis/Valkey cache error is logged (ADR-0024 amendment)

- **A Redis or Valkey cache operation that fails now logs a warning through `Log.warning`** naming the operation (`get`, `set`, `delete`, `clear` or `stats`) and the error, then serves the same fail-open value as before. At most one line per operation per 60 seconds; the next one says how many were held back. An error reply to the clear/stats key walk is now reported instead of ending the walk as if it were empty. A genuine miss logs nothing, and building a backend that cannot be reached still logs only the fallback line. Based on tina4-nodejs#298 by Schalk.
- **The cache factory's fallback warning goes through `Log.warning` too** ("Cache backend '<name>' is unavailable ... falling back to 'file'", plus the install command when a driver is missing). It went to `console.warn`, so it skipped Tina4's log file, level and format; Python logs it through its Log. The `[tina4]` prefix is gone, as Log stamps its own.

### A public form page stores no session (ADR-0119)

- `{{ form_token() }}` rendered for a visitor without a session binds the token to a signed `tina4_csrf` cookie (HttpOnly, SameSite=Lax, Path=/, Secure on HTTPS, browser-session lifetime) instead of storing a session. A visitor with a session keeps the session binding. `CsrfMiddleware` refuses a cookie-bound token without its cookie, with a cookie whose signature does not verify, or with another visitor's cookie (403 `CSRF_INVALID`).
- A response carrying a cookie-bound token is sent `Cache-Control: no-store`, replacing any `Cache-Control` the route set, and `responseCache` never stores it.
- Upgrading: forms rendered before the upgrade keep working (their session was stored and lives until it expires). During a rolling upgrade, an anonymous form rendered by 3.13.171 and posted to an older instance is refused with 403.

### Breaking: one buffered response, strict JSON, explicit types (ADR-0050)

- **A string is never sniffed as HTML.** `response("<h1>x</h1>")` and `send("<h1>x</h1>")` are `text/plain; charset=utf-8`. To send HTML, call `res.html(...)` (or pass `"text/html"`). Migration: grep your routes for `response(`/`send(`/`return` of a markup string and switch them to `res.html(...)`.
- **Helpers buffer; the server commits once.** `json`, `html`, `text`, `xml`, `binary`, `send`, `redirect`, `file`, `error`, `render` and the callable `response(...)` select the representation and return the builder; nothing is written until the handler and the after-hooks have finished. The last helper called wins (it used to be the first), and an after-hook can still change the status, headers or body. Code that hosts `createResponse()` outside `startServer` must call `await commitResponse(res)` after the handler.
- **A handler that returns nothing sends what it set up.** It becomes `204 No Content` only when it never touched the response. `response(null)` with no status is 204; 204, 205 and 304 never carry `Content-Type`, `Content-Length` or `Content-Disposition`.
- **Strict JSON.** `NaN`, either infinity, an integer outside +/-(2^53-1) (a BigInt in range becomes a number), `undefined` (an object property holding `undefined` is left out, as an absent key), a function, a symbol, a symbol key, a `Map`, a `Set`, a cycle, or a class instance with no `toResponseData()`/`toDict()` raise `ResponseSerializationError` naming the path (`$.users[2].balance`), before any response state changes; the client gets the normal 500. A `Date` is ISO 8601 in UTC with `Z` and the fraction trimmed (`.25Z`, never `.000Z`); a `Buffer`/`Uint8Array` inside a structure is base64. An ORM model, a `DatabaseResult`, a GIS `Point`, a docstore `ObjectId` and the MongoDB driver's ObjectId/Decimal128/Long/Int32/Double/Binary serialise as their JSON meaning. `BaseModel.toJson()` and `DatabaseResult.toJson()` follow the same rule. Migration: turn a Map into `Object.fromEntries(map)`, a Set into an array, and give your own classes `toResponseData()`.
- **`file()` has the canonical signature** `file(path, status = 200, contentType = null, download = false, filename = null, root = null)`; the options object (`{ contentType, download, filename, root }`) still works. It streams from the file it opened (64 KiB chunks, with backpressure), answers 404 for a missing file, a directory or a FIFO, 403 for any `..` segment or an escape from `root`, takes its type from the shared extension table (`.html` is `text/html; charset=utf-8`), and refuses a download filename with a separator or control character (`RangeError`).
- **`addHeader()` appends** a value (a second field line) and returns the builder; `header()` still replaces.
- `status()` and the status arguments accept only a whole number from 200 to 599 (`TypeError`/`RangeError`); `redirect()` only 301, 302, 303, 307 and 308. `html()`, `text()` and `xml()` take a string only (`TypeError` otherwise).
- New exports: `ResponseSerializationError`, `ResponseAlreadyCommitted`, `toResponseData`, `toResponseJson`, `isoInstant`, `MIME_TABLE`, `isAnswered`, `commitResponse`. New readers on the builder: `getStatus()`, `getHeader()`, `getHeaders()`, `getBody()`.

### Breaking: health and readiness are system routes (ADR-0046)

- **An application route on an exact reserved path fails startup.** `/health`, `/ready`, `/__health`, `/__ready` and the configured `TINA4_HEALTH_PATH` / `TINA4_READINESS_PATH` belong to the framework; a route of any method on one of them stops `startServer()` with an error naming the path and the word "reserved". Migration: move your own `/health` or `/ready` route to another path (a parameterised route such as `/{slug}` is still allowed and never answers a probe).
- **Health paths are validated literally, never repaired.** `TINA4_HEALTH_PATH=alive` used to become `/alive` and `" /x "` was trimmed; both now fail startup naming the variable. A path is one leading `/` and segments of `A-Z a-z 0-9 . _ ~ -` (no trailing slash, parameters, query or `.`/`..`). Unset or empty selects the default; the health and readiness sets must not overlap. Migration: correct the environment value.
- **Health bypasses application middleware.** Probes are answered before the session load, CORS, rate limiting, every global/group/route middleware (before and after), the auth gate and route matching. Only the request id, the security headers and the request log touch them. Migration: move probe-specific telemetry out of middleware.
- **Readiness is new:** `/__ready` (`TINA4_READINESS_PATH`) and the permanent `/ready` answer `{status, uptime, framework, checks}` (+ `version` in debug): 200 when every registered check passes or none exist, else 503. Each check is `{status, latency_ms}` only, sorted by name; no error text is ever exposed. `Readiness.register/unregister/list/clearApplicationChecks` is exported; a check passes only on exactly `true`. All checks run together against one `TINA4_READINESS_TIMEOUT` deadline (seconds, default 5; invalid fails startup). Opening a database registers the framework `database` check (`SELECT 1`, Firebird `SELECT 1 FROM RDB$DATABASE`, MongoDB `ping`); `Readiness.unregister("database")` downgrades it for good.
- GET/HEAD on a probe send `Cache-Control: no-store` and no `ETag`/`Last-Modified`; `If-None-Match` never yields 304. OPTIONS answers 204 and other methods 405, both with `Allow: GET, HEAD, OPTIONS`. Any response carrying `no-store` no longer gets the automatic ETag.
- Uptime is monotonic (`process.hrtime`) from one start point per server instance; registering routes no longer resets it.
- **Readiness answers 503 from the moment graceful shutdown starts** (ADR-0047). From the signal on, `/__ready` and `/ready` answer `{status: "error", ..., checks: {}}` without running any check, while liveness stays 200 and in-flight requests drain. The listener stops accepting at the same moment, and a keep-alive connection that is idle at the signal is closed, so a probe sees either the 503 or a closed connection; both withdraw traffic.
- **A shared rate-limit provider gates readiness** (ADR-0049). With `TINA4_RATE_LIMIT` on and `TINA4_RATE_LIMIT_URL` not `memory://`, the framework check `rate_limit` is registered: `error` while the limiter reports degraded (the provider is unreachable and requests fail open), `ok` once it answers again. It reads the flag only, never the network.
- `createHealthRoute()` and `createHealthRoutes()` are removed (health is no longer an ordinary route); `healthPath()` remains and now throws on an invalid value. New exports: `Readiness`, `isSystemPath`, `readinessPath`, `SystemRouteError`, `SystemRoutes`.
- **The base image and the `init` Dockerfile carry a `HEALTHCHECK`** on `http://127.0.0.1:$PORT/health`, using the image's own `node` (no curl or wget). Deployment tooling must not assume an `unhealthy` status alone restarts the container.

### Breaking: a bad shutdown timeout stops the start (ADR-0047)

- **`TINA4_SHUTDOWN_TIMEOUT` must be a positive number of seconds.** `0`, a negative number, or anything that is not a plain decimal (`abc`, `30s`, `1e3`, `Infinity`) now makes `startServer()` throw a `ShutdownConfigError` naming the variable, before anything listens. It used to log a warning and drain for 30 seconds. Migrate: set a positive number (fractions are fine, `7.5`), or remove the variable for the 30-second default.
- **`TINA4_SHUTDOWN_TIMEOUT=0` no longer means close immediately.** Use a small positive budget such as `0.5`.
- **The timeout is the whole shutdown budget, split in two.** In-flight requests drain for `timeout - reserve`; the hooks, the database close and the final log flush then get a guaranteed reserve of `min(5s, timeout / 4)`. With the default 30s, requests drain for 25s.
- **The production cluster drains and exits 0.** SIGTERM or SIGINT to the cluster primary (process 1 in a container) used to kill it with 143 and cut off every worker's in-flight request. The primary now stops respawning, tells every worker to drain, waits for them inside the budget, kills only workers still running at the deadline, and exits 0.

### Added

- **`onShutdown(fn)`** runs a function, sync or async, when the process shuts down gracefully. Hooks run once, newest first, before Tina4 closes its own resources, so the database is still open; one that throws is logged and the next still runs. It returns a handle whose `remove()` takes it back, and registering once shutdown has started throws. `isShuttingDown()` says whether it has started. Also exported: `resolveShutdownBudget`, `drainWholeSeconds`, `ShutdownCoordinator`, `ShutdownConfigError`, `shutdownCoordinator`.
- Shutdown logs the same events in all four frameworks: `shutdown_started`, `shutdown_timeout`, `shutdown_resource_error` and `shutdown_completed outcome=drained|forced`.

### Fixed

- A SIGTERM that arrived while the server was still starting (after the port first answered, before the handlers were set up) killed the process with 143 instead of draining. The signal handlers are now set up first thing in `startServer()`, and a signal that arrives early is run as soon as the server can drain. This was the intermittent `gracefulShutdown.test` "a teardown throw during shutdown still exits 0" failure on CI.

### Added

- **`TINA4_COEP`, an opt-in Cross-Origin-Embedder-Policy header (ADR-0097).** Unset or blank sends
  no header, as before. `require-corp`, `credentialless` or `unsafe-none` is sent as written on
  every response the security headers reach (routed, static, 404); with `TINA4_COOP=same-origin`
  that makes the page cross-origin isolated, which `SharedArrayBuffer` and WASM threads need.
  Any other value sends no header and logs one warning naming it. Proven by `test/coepContract.test.ts` on a
  real server.
- **`ormcollection_contract.json` (ADR-0064).** The shared fixture ADR-0064 owed now drives
  `test/ormCollectionContract.test.ts` against a real SQLite file and real PostgreSQL. No behaviour change: all
  four frameworks already agreed on every call.

### Changed

- A connect failure the database driver itself calls a timeout ("timeout expired", "timed out") is now reported as the Tina4 connect-timeout error naming `TINA4_DATABASE_CONNECT_TIMEOUT`, even when it arrives before the bound (libpq times itself on the wall clock). PHP already did this; the driver's error is kept as the cause.
- The database connect-timeout decision (already monotonic only) is the pure `connectTimeoutError(host, port, elapsedMs, budgetMs, cause)`, the same rule and clock as Python, PHP and Ruby. No behaviour change.
- A route parameter never carries a `..` segment: `/files/..`, `/files/%2e%2e` and `/files/a%2F..` now get 404 instead of reaching a `/files/{name}` route with `..` in the parameter (same in all four frameworks).
- A route matches through one trailing slash, as in Python, PHP and Ruby: `/users/` reaches a `/users` route (it got 404). Two or more trailing slashes still get 404.
- The request path is the path as sent: dot segments are no longer resolved, so `/x/../users` gets 404 (it reached `/users`).
- Passwords hashed by tina4-nodejs 3.0.0 to 3.10.67 (`pbkdf2_sha256:iterations:salt:hash`) still verify. New `needsRehash(hash)` is true for them (and for hashes with fewer iterations), so after `checkPassword` passes the app stores `hashPassword(password)` in the `$` form; the generated `/api/auth/login` route now does this. `hashPassword` only ever writes the `$` form.
- **The gallery has moved to [tina4stack/tina4-demos](https://github.com/tina4stack/tina4-demos)** (ADR-0120) (the `nodejs/` folder). If you deployed a gallery demo into `src/`, delete it; [`demos/README.md`](demos/README.md) lists the files. The package no longer ships `packages/core/gallery/`, the dev admin no longer serves `/__dev/api/gallery` or `/__dev/api/gallery/deploy`, and the welcome page shows a short Demos section with links to the demos repository instead of the gallery cards and **Deploy** buttons. The welcome page makes no request of its own.

### Fixes

- The Redis/Valkey cache client reconnects after its server restarts. It kept its first connection for life, so once Redis went away every later cache read and write failed until the process restarted.

### Breaking: CORS policy validated at startup (ADR-0048)

- **`TINA4_CORS_ORIGINS=*` with `TINA4_CORS_CREDENTIALS=true` now stops the app at startup** with an error naming both settings (`CorsConfigError` from `startServer()`). It used to warn and send no credentials header. Migrate: list the exact origins (`TINA4_CORS_ORIGINS=https://app.example.com`), or set `TINA4_CORS_CREDENTIALS=false` if the browser sends no cookies.
- **An invalid `TINA4_CORS_*` value stops startup** naming the setting: an origin with a path, query, userinfo or wildcard host, a scheme other than http(s), `*` beside other origins, an empty list entry (`a,,b`), a method or header name that is not a token, `*` in `TINA4_CORS_EXPOSE_HEADERS`, a credentials value other than true/false/1/0/yes/no/on/off, or a max-age that is not a whole number of seconds. A list may also be a JSON array (`["https://a.example","https://b.example"]`). A configured origin is compared as `scheme://host[:port]` lower-cased, so `https://App.Example:443/` matches the browser's `https://app.example`.
- **The policy is read once, after `.env`**, and every request uses it, `cors()` and a `CorsMiddleware` registered by hand alike; changing the environment while the app runs changes nothing.
- **New: `Access-Control-Expose-Headers: X-Request-ID`** on an allowed cross-origin response (never on a preflight or a refusal), so browser code can read the request id. `TINA4_CORS_EXPOSE_HEADERS` changes the list.

### Added: the logger can name a wrapper's caller

- **`levelsBack` on every `Log` event method** (`debug`, `info`, `warning`, `error`, `critical`; the third argument, `Log.info(msg, undefined, 1)`). A logging helper passes `1` and the `function` field (`TINA4_LOG_FUNC=true`) names the helper's caller instead of the helper. The default of 0 stamps exactly as before, a negative value counts as 0, and a depth past the top of the stack leaves `function` out. An anonymous function counts as a frame. The value must be an integer: `"1"`, `1.5`, `true`, `null` or `NaN` throws `LogArgumentError` naming `levels_back`, and nothing is written (`"1"` used to act as 1 and `1.5` skipped 2). A context key called `levels_back` is still ordinary data. Started by Schalk in #296.
- **Deep stacks are reached.** The caller walk read `new Error().stack`, which stops at `Error.stackTraceLimit` (10 by default), so `levelsBack` of 7 or more named nothing. The limit is raised for that one capture and put back.
- **The logger finds its own frames by function identity, not by name.** An app function or facade method called `info` or `error` used to be skipped as if it were the logger: it was never stamped, and a facade that passed `levelsBack = 1` named one frame too high. Both are fixed, in source and in the bundled `dist`.

### AutoCrud pagination bounds (PAGE-DEC-01)

- The list endpoint now clamps the low end the way it already capped the high end. `?limit=0` or a negative `?limit=` gives a one-row page (on 3.13.170 it read the whole table past the 100-row cap on SQLite and gave an empty page on PostgreSQL), `?offset=7&limit=0` is the row at offset 7 instead of a `NaN` page, and an offset past 9007199254740991 (2^53-1), sent directly or worked out from a huge `?page=`, is clamped to it instead of answering 500. A non-numeric `?limit=`, `?offset=` or `?page=` (`?limit=abc`) falls back to its default instead of answering 500 (`parseInt("abc")` is `NaN`, and `Math.max(1, NaN)` is `NaN`). Node's default page size is still 100 and `?per_page=` is still not read. Thanks to Schalk (SAB13711), who wrote the clamp.
- The reported `page` is capped at 9007199254740991 as well. With the offset at that ceiling and `?limit=1`, the page worked out to 2^53, which the strict JSON encoder refuses, so `?offset=<huge>&limit=1` answered 500; it now answers 200 with `page` 9007199254740991. `DatabaseResult.toPaginate()`, `ModelCollection.toPaginate()` and the `page` that `buildQuery()` returns cap the same way for a direct caller.
- **`buildQuery()` is public, and its numbers changed for direct callers too.** It floors `limit` at 1 (a `limit` of 0 or less used to reach the SQL as given), clamps `offset` to 9007199254740991, and returns the `page` worked out from that clamped offset. `parseQueryString()` ignores a `page`, `limit` or `offset` that is not a whole number instead of returning `NaN`.

## 3.13.170 - 2026-12-05

### Hardening and behaviour changes

- **A token always expires.** `getToken(p, secret, 0)` / `getToken(p, 0)` now uses the default lifetime (`TINA4_TOKEN_EXPIRES_IN`, then `TINA4_TOKEN_LIMIT`, then 60 minutes); a lifetime of 0 used to mint a token with no `exp`. A negative lifetime also uses the default, with one warning (it gave a token that had already expired) (#261).
- **A failed Bearer token is a 401.** When the Bearer token fails verification, the gate answers 401 even if the body token, the session token or a live SSO session would authenticate the request (all three let it through before) (#261).
- **`FreshToken` keeps the expiry it arrived with.** For a body `formToken` the gate returns the same token instead of re-signing it with a new full lifetime (#261).
- `validToken` returns null for a signed token whose payload is not a JSON object (the gate used to set `req.user` to it) (#261).
- **Password hashes:** `checkPassword` refuses a stored iteration count that is not a plain whole number from 1 to 5,000,000 (`1000x` was read as 1000), or an empty salt or hash, before any hashing; `hashPassword` throws `RangeError` outside that range. `MAX_PASSWORD_ITERATIONS` is exported. The default stays 260000 (#261, #265).
- A JSON body with an unpaired surrogate escape (`\ud800` alone) is read as malformed JSON: `req.body` is the raw string. Such values used to turn into U+FFFD, so two different ones compared equal (#265).
- A route with `.role()`/`.can()` that is also `.noAuth()` keeps its guard in either order (no token is 401, the wrong role is 403); it used to answer anonymous callers in both orders. `listRoutes()` gains a `guarded` flag, and the MCP route list and Swagger report such a route as needing a token (#257).
- With `TINA4_CSRF` on, a Bearer value with whitespace around it no longer exempts a write from the form-token check. The scheme is read in any case (`bearer`, `BEARER`) by the gate, `authMiddleware`, `authenticateRequest` and the form-token check (#257, #261).
- **Proxy headers:** the session cookie's `Secure` flag, HSTS, the CORS same-origin check (including `X-Forwarded-Host`) and the WSDL endpoint address honour forwarded headers only from a peer listed in `TINA4_TRUSTED_PROXIES` (#260).
- **Sessions:** a failed store read keeps the cookie's id but marks it unconfirmed, so for the rest of that request nothing is written under that id and no cookie is sent (#260).
- **Sign-in:** the README and skill references now call `req.session.regenerate()` at sign-in, so the id the browser had before signing in does not open the signed-in session. Do the same in your own sign-in routes (#264).
- **SSO:** introspection mode (the default) now checks the ID token's `iss`, `aud`/`azp`, `exp`, `iat`, `sub` and `nonce`, as `TINA4_SSO_VERIFY=jwks` does; its `sub` must match the introspected subject, and a refresh that returns an ID token is checked the same way. `iat` is required in both modes. A wrong `state` gets a 400 without cancelling the sign-in in progress (#258).
- **SSO settings have ceilings:** `TINA4_SSO_CLOCK_SKEW` at most 300 and `TINA4_SSO_JWKS_MAX_AGE` at most 86400, plain ASCII digits only; anything else fails configuration with an error naming the setting (#265).
- **`req.path` is the path the router matches:** percent-escapes decoded once, except `%2F` and `%25`. The new `req.rawPath` is the path as sent (#262).
- **Response cache:** an entry never outlives the response's own `s-maxage`/`max-age`/`Expires`, and a response that is stale on arrival is not stored (#262).
- The dev dashboard's `scaffold/run` validates the generator kind before it reaches a child process (#263).
- `tina4 generate` creates files with an exclusive write, so a file created between the existence check and the write is never overwritten (#266).

### Fixes

- **The API key works as documented.** `Authorization: Bearer <TINA4_API_KEY>` opens secured routes (it answered 401). No user is attached, so `.role()`/`.can()` routes still answer 403. With `TINA4_CSRF` on, a write authenticated by the key is not asked for a form token (#257, #261).
- `getToken` and `refreshToken` honour `TINA4_TOKEN_EXPIRES_IN`/`TINA4_TOKEN_LIMIT` (both were a fixed 60), as do Frond form tokens (`abc` gave tokens that had already expired). New exports: `bearerFromHeader`, `tokenLifetimeMinutes`, `isIdentityPayload` (#261).
- The dev MCP `route_list` reports `.noAuth()` routes as public (#256).
- `syncModels()` adds missing columns on PostgreSQL and MySQL (it logged "Added column" and created nothing), and an old `tina4_migration` table is upgraded, so `migrate()` no longer re-runs applied migrations. A bad field definition now makes the sync throw (#254).
- The route helpers (`Router.get/post/put/patch/delete/any`, the instance methods, the top-level route functions and `RouteGroup`) pass the `template` argument on, so the template is rendered instead of the handler's object being sent as JSON (#255).
- **Sign-out always works.** `POST /auth/logout` is public and ends the local session even after the provider's token lifetime has passed, or with no session. `post_logout_redirect_uri` defaults to the local path on the origin of `TINA4_SSO_REDIRECT_URI` (#258).
- **Session cookie:** it is re-sent on every response for a stored session; `destroy()` sends an expired cookie; `gc()` sweeps the MongoDB store (#260, #264).
- **Concurrent session saves:** the file store writes to a temporary file and renames it into place, so a reader never sees a half-written record, and resuming a session no longer writes the record back at the start of the request. Across processes the later save wins (documented in CLAUDE.md) (#260).
- MongoDB session store credentials (in `TINA4_SESSION_MONGO_URI` or `TINA4_SESSION_MONGO_USERNAME`/`TINA4_SESSION_MONGO_PASSWORD`) are passed to the driver; they were read and then dropped (#264).
- `res.render(...)` with no status keeps a status set with `res.status()` (#262).
- `new Api("")` sends its Authorization header, and per-call Authorization/Cookie headers, to the URL each call names. A redirect to another origin still drops them (#262).
- `WSDLService.register(router)` works with Tina4's Router (the service's routes never answered), and the replies go out as `text/xml` (#262).
- A Kafka broker socket that drops while idle no longer crashes the app, and MQTT and Kafka never send an IP address as the TLS server name (Node 25 refuses one) (#263).
- The rate limiter sweeps idle addresses once a window, and the `RateLimiter` class sweeps too (#259).

### Windows

- A server that had used `fetch()` no longer crashes with a libuv assertion when it exits: a handled shutdown lets Node exit once the event loop drains (#263).
- The boot port check probes the server's own host and reads the listening table; the port-takeover lookup matches the exact local port (#263).
- The MCP `file_write` tool syntax-checks the files it writes, using the project's own TypeScript; tina4-ai installs without `which`; the `cd` hint printed by `init` changes drive and handles spaces; an MSSQL URL's `?options` are no longer read as part of the database name (#263).
- The full Node suite runs on Windows against the lab services (#263).

### Behaviour changes users will notice

- **Rate-limit settings are checked at startup.** A `TINA4_RATE_LIMIT` or `TINA4_RATE_WINDOW` that is not a positive whole number makes `startServer()` reject with `RateLimitConfigError` (exported) naming the setting. `false`, `0`, `no` or `off` switches the built-in limiter and `RateLimiterMiddleware` off (logged once); `off` was read as no limit and `0` refused every request. The policy is read once, before cluster workers fork. Health and readiness probes are never counted. The limiter stays on by default (100 requests a minute) (#259).
- **SSO starts while the provider is unreachable.** One warning is logged and the app serves; the SSO routes answer `503 SSO_PROVIDER_UNAVAILABLE` and retry discovery at most once every 60 seconds (#265).
- **`TINA4_SESSION_TTL=0` never expires,** and the cookie lasts for the browser session (it went out with `Max-Age=0`). Negative, decimal and text values use 3600 with one warning (#260).
- An invalid `TINA4_SESSION_NAME` (not an HTTP token) is replaced by `tina4_session` with one logged error; a line break in it used to fail every request (#264).
- A MongoDB session store with credentials needs the `mongodb` package; without it (or with `TINA4_MONGO_FORCE_RAW`) each operation fails with an error naming it (#264).
- A body `formToken` that fails verification is skipped, so a signed-in user posting a stale form is authenticated by the session (#261).
- On a request the auth gate refuses, the app-wide after-hooks now run and the route's own do not (#262).
- The publish workflow uses npm trusted publishing only; the unused token variable is gone.

### Upgrade notes

- If your app ever minted tokens with a lifetime of 0, those tokens never expire: rotate `TINA4_SECRET`.
- Behind a TLS-terminating proxy, list it in `TINA4_TRUSTED_PROXIES` (or set `TINA4_SESSION_SECURE=true`). Only a listed proxy's forwarded headers count for the session cookie's `Secure` flag, HSTS, the CORS same-origin check and the WSDL address, and the rate limiter tells clients apart only through a listed proxy.
- A MongoDB session store with credentials needs the official driver: `npm install mongodb`.
- An invalid rate-limit setting now stops startup: check `TINA4_RATE_LIMIT` and `TINA4_RATE_WINDOW` before you deploy.

## 3.13.169 - 2026-12-02

### Changed (behaviour changes, read before upgrading)

- **Strict boot discovery (ADR-0112).** Outside `TINA4_DEBUG`, a file in `src/routes`, `src/orm` or `src/models` that fails to load now stops startup: the server names the file and exits 1 before listening, instead of serving without it. In the production cluster a worker reports the refusal to the primary, which stops the cluster and exits 1 rather than re-forking workers that fail again. `TINA4_STRICT_DISCOVER=false` restores the old behaviour; debug and re-discovery keep skip-and-log. `DiscoveryError` is exported (#244).
- **Database URL query options are connection options (ADR-0113).** The query string no longer ends up in the database name and is passed to the driver. An option the engine cannot honour now fails at connect, naming the key and never the value, instead of being ignored: for example `?sslmode=prefer` on PostgreSQL. Honoured keys: PostgreSQL `sslmode` (`disable`, `require`, `verify-ca`, `verify-full`), `sslrootcert`, `application_name`; MySQL `charset`; SQL Server `encrypt`, `trustServerCertificate`; Firebird `charset`. `?sslmode=require` on PostgreSQL and MySQL now applies; before, the query was dropped and the connection was plain text. Firebird `?charset=` now reaches the driver (#249).
- **Default connection pool of 10 (ADR-0074).** `TINA4_DB_POOL` unset now means 10 connections, opened as needed (one at rest). `0` keeps the single exclusive connection. SQLite always uses one connection. A single connection is lent exclusively (the ORM borrows it too), and a busy pool makes a borrower wait up to `TINA4_DB_POOL_TIMEOUT` seconds (default 30) before it fails with `DatabasePoolExhausted` (#247).
- **Binary `Api` response bodies (ADR-0109).** A response body that is not valid UTF-8 comes back as a `Buffer` instead of a garbled string (#240).
- **Docker base pinned.** The image and the `init` scaffold use `node:24-alpine3.23` (the scaffold was `node:22-alpine`) (#245).

### Security

- WebSocket connections are released when the peer closes its side, on every server path (`WebSocketServer`, the integrated server, the dev-reload channel), so a half-closed connection no longer stays counted (GHSA-fmhv-22fq-j3p4, high; #246).
- New `TINA4_WS_MAX_CONNECTIONS` cap (default 10000): a connection past it is answered 503 before the handshake, and a closed connection frees its slot (#246).
- New `TINA4_WS_MAX_FRAME_SIZE` limit (default 1 MiB): a frame whose declared length is over the limit, or a 64-bit length with the top bit set, is refused on its header before the payload is buffered. The connection is closed with a logged warning and the server keeps serving. A value that is not a positive whole number uses the default (#239).
- An error raised after the response has started is logged and the response is ended, rather than a second status line being written, so the server keeps serving (GHSA-438h-c748-8274, medium; #250).
- The value of a secret-valued URL option (`pass`, `pwd`, `passwd`, or any name containing `password`, `secret` or `token`) is masked wherever a connection URL is shown, and the dev MCP `env_list` masks values the same way (#251).

### Added

- `TINA4_SSO_VERIFY=jwks` verifies the ID token against the provider's JWKS (RS256 and ES256; `iss`, `aud`, `azp`, `exp`, `nbf` and `nonce` checked), so providers without an introspection endpoint such as Microsoft Entra ID work (ADR-0114). `TINA4_SSO_CLOCK_SKEW` (default 60) and `TINA4_SSO_JWKS_MAX_AGE` (default 3600) tune it; a token with no `kid` is accepted only when exactly one key fits. In introspection mode the UserInfo claims are merged only when their `sub` matches (#242).
- `Database.addConnectHook(hook)` runs on every connection and is replayed after a PostgreSQL reconnect, before any statement. `TINA4_DB_RECONNECT_RETRY` (default true) can be set to false to surface a dropped connection instead of re-running the statement. A drop after a raw-SQL `BEGIN` no longer re-runs the failing statement alone and commits half the transaction (#244).
- `generate route reports/sales` accepts a nested name. Every other generator that turns the name into an identifier refuses a nested name before writing anything, and a generate that fails part-way removes the files and folders it created (#248).

### Fixed

- `migrate()` on PostgreSQL created its tracking table with SQLite DDL when the app went through `initDatabase()`; the engine now comes from `getDatabaseType()` (#249).
- AutoCrud `POST` answered 500 on MySQL and SQL Server because the engine was read from a class name; it now uses the engine's own insert syntax (#252).
- `res.stream()` sends `Buffer` and `Uint8Array` chunks byte-for-byte, and the keep-alive heartbeat comment is only written on `text/event-stream` (#240).
- A path parameter named `request`, `req`, `response` or `res` no longer replaces the handler's request or response argument (#240).
- `npx tina4nodejs ...` runs the CLI when started through the npm bin symlink; it printed nothing and exited 0 before. Fixed by M1gael (#237).

## 3.13.167 - 2026-11-30

### Security

- The `Api` client no longer follows a redirect from https to http, or a 307/308 that would resend a request body to a different origin; the 3xx is returned to the caller (GHSA-9pmj-4fhx-wh27, low). Same-origin 307/308, 301/302/303 (non-GET still becomes GET) and bodiless cross-origin redirects behave as before. `download()` writes only a 2xx response body. A header refused by node:http (CR, LF or NUL in a value, or a name that is not a token) now produces the client's normal error result instead of a rejected promise, and `stream*` throws `ApiStreamError` (#218).
- Routes match with `%2F` and `%25` kept encoded, and each parameter (HTTP and WebSocket) is decoded exactly once; the same rule as tina4-php and tina4-python. The `/__dev` gate tests the same decoded path the router matches, so an escaped `/__dev` cannot slip past it. An encoded slash stays inside its segment, `+` stays `+`, and `/admin%0A` is still a 404 (#219).
- CSRF form tokens fail closed on session binding. The id is read through the session's `getSessionId()`, and a token must be bound to the request's own session: a bound token with no session or another session is refused (403), and an unbound token is refused on any request that has a session. Forms rendered with `{{ form_token() }}` during a request are unaffected. **Upgrade:** code that hand-mints `getToken({type: "form"})` and posts it must render the token in the request instead (#220).
- Static files are found by their decoded name, and the traversal, dotfile, confinement and Swagger-gate checks all run on the decoded path, so `%2e`, `%2F`, `%5C` and `sw%61gger` are refused exactly like their literal forms. A path that decodes to invalid UTF-8 or a control character is never looked up (#221).
- The health endpoint (`/health`, `/__health`, `TINA4_HEALTH_PATH`) reports `version` only with `TINA4_DEBUG=true`; in production the body is `{"status", "uptime", "framework"}` (ADR-0078). Import `TINA4_VERSION` from `@tina4/core` instead. `GET /__frond/live/{name}` answers an unknown name with a `text/plain` 404 instead of reflecting the name as HTML (#223).

### Fixed

- A route with a literal non-ASCII or space segment is reachable (`/caf%C3%A9` reaches `/café`), a known path with the wrong method answers 405 instead of 404, and a malformed or non-UTF-8 escape in a parameter no longer answers 500 (#219).
- A public file named `my file.pdf` or `café.png` is served at `/my%20file.pdf` or `/caf%C3%A9.png` instead of answering 404 (#221).
- `Api`: an explicit `contentType` wins (also for object bodies and over a stream's per-call header), else a Content-Type configured on the client, else `application/json`. The headers object handed to a custom `transport` holds one key per header name, matching what goes on the wire (#222).
- An idle keep-alive connection closes after `TINA4_REQUEST_TIMEOUT`, as in Python, PHP and Ruby (ADR-0068); node:http's own 5-second default closed it whatever the setting said. `0` leaves idle connections open (#224).

## 3.13.166 - 2026-11-24

### Security

- Modifiers chained on `any()` reach every method (GHSA-f82h-25x5-fq7g, high, reported with a patch by Michael Smit). `any()` registered one route per method and returned the ref of the last one, HEAD, so `.secure()`, `.role()`, `.can()`, `.noAuth()`, `.noCsrf()`, `.cache()` and `.middleware()` changed HEAD only: an "admin only" `any()` route answered GET to anonymous callers and every method to any valid token. The ref now covers every route the call registered; `RouteGroup.any`, static `Router.any`, top-level `any()` and `Router.add("ANY")` all go through it. `any().noAuth()` now opens the write methods too (CSRF still applies), a plain OPTIONS to a secured `any()` route answers 401/403 (CORS preflight still 204), and `any().middleware()` runs for every method (#215).
- Database URL redaction never prints the password (GHSA-h2mr-m3v3-cq8c, reported by Michael Smit). A password containing `/ ? # @ %` or a space, a URL with one slash or no colon after the scheme, a URL with no host, or a non-numeric port printed the password, or part of it, in startup logs, connection errors and exception messages; `new URL`'s `TypeError` (which carries the input) rode along as a cause. One shared rule now finds the password (userinfo ends at the last `@`) and one splitter parses every connection URL. Covered: the database adapters (mssql and firebird no longer split at the first `@`), the Mongo driver and DocStore, MQTT (four messages quoted the raw URL), RabbitMQ, the boot log, the websocket backplane and dev-admin, which returned the raw URL and now treats the redacted form as "unchanged" on save. A logged or JSON-stringified `GraphUrl` hides its password. An unencoded `@` in a query or path is refused (encode it as `%40`); `scheme:/` and `scheme//` are refused (#216).

### Fixed

- A failing seed file fails loud (ADR-0108). `FakeData.seedDir` swallowed a failing file; it now stops at it, logs it and throws `SeedError` (exported from `@tina4/core`) naming the file, the files that ran before it and the cause. It calls a seed module's named `run()` export, the shape `generate seeder` writes, when there is no default export. `tina4nodejs seed` stops at the first failing file and exits 1, picks up `.js` seeds and skips `_` files (#214).
- Windows: Ctrl+Break and the `CTRL_BREAK_EVENT` a console or service manager sends drain the server and exit 0; with no `SIGBREAK` listener the process was killed mid-request (#213).

## 3.13.165 - 2026-11-22

### Fixed

- `tina4nodejs serve` no longer refuses a free port on a slow host. The port check spawned a child `node` with a one-second timeout and treated any failure as "in use", so where starting `node` takes longer (arm64 under emulation, a small board, a CPU-throttled container) a free port was refused outside dev mode. Only a real `EADDRINUSE` counts as held now; when the probe cannot tell, the real bind decides and reports its own error. This was the known issue in 3.13.164, and 3.13.163 had it too (#209).
- Templates, routes, models and `FakeData.seedDir()` seed files load from any path. They were imported through a hand-built `file://` string, which broke on a Windows drive letter and on `#`, `?` or `%` in a path on any platform, and `seedDir()` swallowed the error, so seeds silently never ran (#211).
- Windows: `npm`, `npx` and a `tina4.cmd` / `.bat` client start. `tina4nodejs lint`, delegated CLI commands, dev-admin install and generate, and the MCP syntax check failed with ENOENT, then EINVAL after Node's batch-file hardening; the syntax check took ENOENT for "tsc missing" and skipped silently. Batch files run through `cmd.exe` with every argument quoted and escaped, so an argument always arrives as text and never runs as a command (#211).
- Windows: the broken-import marker name drops the drive letter's colon. It kept `C:` in the filename, so NTFS wrote an alternate data stream and no `data/.broken/*.broken` listing found the marker (#211; same rule in tina4-python#328, tina4-php#372, tina4-ruby#183).
- Production cluster mode sets round-robin scheduling before the first fork, unless `NODE_CLUSTER_SCHED_POLICY` is set. Node's default on Windows is OS scheduling, which can send every request to one worker (#211).
- The database session handler's `close()` releases the SQLite connection it opened itself. It never closes an injected one, it is idempotent, and the next use reopens lazily (#211; same rule as tina4-php and tina4-ruby).
- ProjectIndex keys always use `/`, matching PHP; they used `\` on Windows (#211).

### Changed

- AI skills: tina4-developer-nodejs carries `updated_for_version: 3.13.165`. Its content changed in 3.13.164 while the field still said 3.13.147, so an older install reported itself current; it now reports itself out of date.
- Test-only: the suite runs on Windows. Tests that assumed POSIX paths, `.cmd` shims, process groups or shell scripts use portable equivalents, the vitest suites start, and the `packages/cli` build banner is quoted for both `sh` and `cmd.exe`, so `npm ci` works on Windows (#210).

## 3.13.164 - 2026-11-17

### Fixed

- Class-level template globals, filters and tests (`Frond.addGlobal` / `addFilter` / `addTest`) now reach every page `res.render` produces, whenever they are registered; the auto-wired `t()` lived on `startServer`'s own engine, so `{{ t('greeting') }}` rendered empty in `res.render` templates. Instance-level registrations stay local to their engine (#204, #207; ADR-0106, ADR-0107; parity with tina4-python, tina4-php, tina4-ruby).
- `/__dev/api/system` reports memory truthfully: `memory_mb` and `current_mb` are the process's current RSS (they were the V8 heap, which leaves out Buffers), and `peak_mb` is the real peak (it was the current RSS) (#197).
- An unreachable database at boot is reported as "Database could not be reached (<url>): <error>" instead of "ORM not available (install @tina4/orm to enable)", and startup migrations no longer claim "no database configured" when one is configured. "ORM not available" now appears only when the module is genuinely missing (#199).
- `tina4nodejs serve` no longer prints "Port N is in use; takeover is disabled outside dev mode" for a port nothing holds (#198, parity with tina4-php#362, tina4-python#318, tina4-ruby#173).

### Changed

- AI skills: the shared tina4-maintainer and tina4-js skills are synced with tina4-python; tina4-developer-nodejs's contradictions are fixed against the code (`all()` takes limit/offset not a WHERE string, `request.params` is route-only, `export const noAuth` on file routes, the `tina4stack/tina4-nodejs` base image, no `{% query %}` tag); the skill forbids patching the framework (#202, #206).
- AI tool files point at `CLAUDE.md` for the full API (#203).
- `llms.txt` follows the llmstxt.org specification, with link lists to the markdown docs and a CI check (#201).
- Test-only: the dev-admin tests drive every `/__dev/api` endpoint over real HTTP; the fake request/response helpers are gone (#200). The raw-TCP contract tests take their own free port instead of the HTTP port + 1 (#196). The raw-TCP and graceful-shutdown tests start the server as one process, so they read the server's own exit code; a `tsx` wrapper in front of it could exit 143 under load while the server itself drained and exited 0 (#205).

## 3.13.163 - 2026-11-13

### Fixed

- A Kafka tombstone (a null-value record, such as a Debezium delete marker) no longer stalls the consumer. The decoder answered a tombstone with the same null it uses for "nothing", without its offset, so the read offset never advanced: every `pop()` returned null, the records behind the tombstone were never delivered, and nothing reported an error. `pop()` now steps past a tombstone (or an empty value) and keeps reading within a 1 s deadline, capping the broker's long-poll wait to the time left once past one, and stops rather than spins if the offset would not advance. The fetch long-poll stays at Node's 1 s (not PHP/Python's 5 s), because `pop()` is synchronous and blocks the event loop while it waits. Nothing is committed on the tombstone path: acknowledging the next record commits past the skipped tombstones. Verified against a live broker producing real tombstones (#194, parity with tina4-python#309, tina4-php#357, tina4-ruby#169).
- Correction to the 3.13.162 entry below: it says Node "was never affected" by the tombstone bug. That is true of the crash only; the Node consumer stalled at a tombstone in 3.13.162 and earlier, fixed above.
- `tests()` judged the Promise an async test function returns, not what it resolves to: `expectTrue` always passed (so a failing async test showed green), `expectEqual` always failed, and a rejection escaped unhandled. `runAll()` stays synchronous and now reports a Promise-returning test as an error pointing to the new `runAllAsync({ quiet, failfast, timeoutMs })`, which awaits each call and reports one still pending after `timeoutMs` (default 30000) as an error. The `tina4nodejs test` CLI uses `runAllAsync()` (#191, parity with tina4-python#307).
- An MCP resource with an async handler read back as `{}`: `resources/read` serialised the Promise instead of awaiting it, and a rejecting handler also returned `{}` with an unhandled rejection. It is now awaited like `tools/call`, and a rejection is a JSON-RPC -32603 error (#193, parity with tina4-python#311).

## 3.13.162 - 2026-11-10

### Changed

- Version bump to keep all four frameworks (Python, PHP, Ruby, Node.js) on one version line. The substantive fix in 3.13.162 is the Kafka tombstone (null-value) consumer crash in the Python and Ruby consumers (tina4-python#303). Node's pure-protocol Kafka decoder already guards a null value-length field, so Node was never affected — this is a version-only bump for Node.

## 3.13.161 - 2026-11-09

### Fixed

- TestClient now loads `.env` the way the app does (first-wins, `.env.local` then `.env`), so a test that does not start a server still sees `TINA4_SECRET` and other variables instead of failing with a misleading error that points at `.env` (#296).
- `TestResponse` response-header lookups are now case-insensitive, matching `getHeaderList`, so an assertion like `headers["Location"]` finds a header emitted as `location` instead of returning undefined; the stored shape (lower-case keys, last value, emission order) is unchanged (#300).

## 3.13.160 - 2026-11-07

### Fixed
- The secure-by-default auth gate answered a tokenless request to a protected route with
  a raw `401 {"error": "Unauthorized"}` body whatever the client's `Accept`, and a
  role/permission-guarded (RBAC) route answered a bare `403` the same way — so a browser
  that posted a form after its session expired saw raw JSON instead of the error page. The
  gate (`authGate.ts`) now returns the refusal and the server renders it through the shared
  negotiated renderer (`renderNegotiatedError`, ERR-DEC-02): a browser gets
  `errors/401.twig` / `errors/403.twig`, an API client the
  `{error, code, message, status, request_id}` envelope (#342). Keeping the renderer out of
  the gate preserves the auth path's node:-builtins-only import boundary.
- A throwing middleware `beforeX`/`afterX` hook answered a raw `500 {"error": "Internal
  Server Error", "status": 500}` body regardless of `Accept`. `middleware500` now negotiates
  the same way — `errors/500.twig` for a browser, the JSON envelope with the request id for
  an API client — while keeping the exception out of the body (CWE-209) (#342).
- `401` gained its `UNAUTHORIZED` entry in the error-code-name map, so the negotiated 401
  JSON envelope carries a real code rather than `HTTP_401`.

## 3.13.159 - 2026-11-06

### Fixed
- A route handler that returned a dict/array/string instead of calling `res.json()`
  answered an empty 200 with no error and no log line — the value was dropped. The
  return is now coerced through the auto-detecting `response()` callable (dict/array →
  JSON, string → HTML/text), skipped when the handler already sent (template render,
  `res.json`, a stream) so an explicit `res.json` is never double-sent (#289).
- `generate route/service/queue/websocket/listener` co-emitted a test that asserted the
  stub still threw, so filling the handler in correctly turned the project's own suite
  red. The generated test now asserts the handler is wired and stays green both as the
  scaffold stub and once implemented (#270).
- `tina4nodejs migrate` applied a freshly scaffolded comment-only migration and recorded
  it passed, so the real SQL written later under the same filename never ran. The runner
  now keeps a migration pending while it still bears a `tina4:edit` marker and has no
  executable SQL; a scaffolded `CREATE TABLE` is real DDL and still applies (#288).
- `generate migration create_*_view` scaffolded a runnable `CREATE TABLE <name>_view`, so
  `migrate` built a table and never the view. A `*_view` name now scaffolds commented
  `CREATE VIEW` guidance that is kept pending until written (#297).
- The generated main migration `.sql` embedded a `-- DOWN DROP TABLE` section that the
  runner executed right after the CREATE, silently undoing the migration. The main file
  is now UP-only (rollback reads the sibling `.down.sql`), matching the other frameworks.

## 3.13.158 - 2026-11-05

### Added
- Raw TCP service primitive (feature 142, ADR-0102): an in-process TCP listener with
  on_connect/on_data/on_close callbacks and a connection registry for server->device push.
- ORM chainable `skip()` / `offset()` / `take()` on the query builder.
- CodeQL static security scanning in CI.

### Changed
- Kafka queue backend commits consumer-group offsets durably, per record, and consumes
  externally-produced records (ADR-0105).
- Frond `date` filter accepts both strftime and Twig/PHP `date()` letters (ADR-0103); an
  unclosed `{% block %}` now fails loud (ADR-0104); `form.collect()` sends every selected
  option of a `<select multiple>`.

### Security
- frond.js no longer sends the signed-in bearer token to another origin or accepts a
  FreshToken from one, and no longer writes the token into a `formToken` field
  (GHSA-q2gc-fpw5-3v3c).
- The dev-reload WebSocket is gated on the raw socket peer, not only the Host header (GHSA-9rmh-cqxg-g7fm).
- Resolves additional advisories shipped in this release; full notes in the documentation.
- The request logger logs the path only, keeping query-string secrets out of the log (GHSA-685j-v6qp-54w7).

## 3.13.157 - 2026-11-02

### Added
- Parity regression guard for the Frond malformed-`{% endblock %}` contract
  (`test/frondMalformedEndblockHang.test.ts`). Node's `extractBlocks` is already
  safe (it advances `pos` after the inner loop); this locks the contract against
  the hang fixed in tina4-python#271. Version bump keeps all four frameworks in
  lockstep.

## 3.13.156 - 2026-11-01

### Added
- Kafka queue: `queue.push(payload, delay, priority, true)` (and
  `produce(..., true)`) now produces the value with NO Tina4 envelope
  (`{id, payload, status, attempts, ...}`) and no injected `id`, so a non-Tina4
  service consuming the topic receives the exact top-level schema it expects
  (tina4-nodejs#264). Kafka-only; the file/rabbitmq/mongodb backends refuse
  `raw=true` by name (the envelope is internal bookkeeping that pop/retries/
  dead-lettering depend on). The default path is unchanged.

### Fixed
- Kafka queue: the consumer config hardcoded `auto.offset.reset: "earliest"`, so
  a new consumer group could not opt into `latest`. `consumerConfig()` now reads
  `TINA4_KAFKA_AUTO_OFFSET_RESET` (then the bare `KAFKA_AUTO_OFFSET_RESET`) via
  the exported `kafkaOffsetReset()` helper, defaulting to `earliest` so current
  behaviour is unchanged (tina4-nodejs#263). Surfaced on the declared consumer
  config for parity; this backend reads records from the earliest retained offset.

## 3.13.155 - 2026-10-29

Version bump for cross-framework parity. No Node.js framework changes this
release — the 3.13.155 fixes were in tina4-python's scaffolding generator and
development server (generated sync-ORM handlers, the generated test secret, and
a serve test port above 65535). Node already handled every one of those cases
(generated handlers `await` the async ORM; the generated secret is already ≥ 32
bytes; the `aiPortInRange` guard skips an out-of-range test port).

## 3.13.154 - 2026-10-23

### BREAKING
- Realtime (WebRTC): `GET /api/rtc/config` (which mints ephemeral TURN
  credentials) and the `/ws/rtc/{room}` signalling socket now require a valid
  token by default (ADR-0101, tina4-python#252). They were public, with no way
  for an app to close them, so the TURN relay was an open resource. Opt out with
  `TINA4_RTC_REQUIRE_AUTH=false` (or `0`/`no`/`off`) for anonymous calling; any
  other value keeps them secured. If your app relied on the open routes, set
  that env var.

### Fixed
- CSP: the per-response nonce is no longer injected into a `script-src` /
  `style-src` directive that already carries `'unsafe-inline'` (ADR-0100,
  tina4-php#330). A browser ignores `'unsafe-inline'` once a nonce joins the same
  directive, so inline content an app deliberately allowed through `TINA4_CSP`
  was silently blocked from 3.13.143 on. The app's explicit choice now wins; the
  strict default policy is still nonced.

### Changed
- Frond: added a cross-framework guard test pinning that a bare zero-argument
  callable global auto-calls and its return value is used (ADR-0085,
  tina4-documentation#90). Node is the reference implementation; its behaviour is
  unchanged - Python, PHP and Ruby were aligned to it.
- Skills: the maintainer skill gains an off-skill self-audit reflex.

## 3.13.153 - 2026-10-21

### Fixed
- Skills: restore the bundled AI skills that earlier releases dropped —
  tina4-seo and tina4-a11y (#117), and tina4-design's stop-and-wait approval
  gates (#128). No framework code change; this release re-tags the restored
  skills so the install bundle and its CDN fallback mirrors carry them again,
  and the bundle generator now refuses to ship a skill set smaller than the one
  already published.## 3.13.152 - 2026-10-20

### Fixed
- Database: the PostgreSQL adapter recovers after a dropped connection even
  when the first reconnect attempt itself fails, so a query run over a dead
  link no longer wedges once a reconnect failed (#242). Transaction control
  (`BEGIN` / `COMMIT` / `ROLLBACK`) stays raw and surfaces its own failure, the
  in-transaction flag is cleared even when a commit or rollback throws, and the
  `Client` carries an `error` listener so a mid-flight drop no longer crashes
  the process. Reconnect-after-drop is now at parity across Python, PHP and
  Ruby too (#244).
- CLI: `--help` / `-h` on any command prints that command's usage and changes
  nothing. Before, handlers never looked for it and ran for real:
  `generate model --help` wrote a model named `--help`, `init --help`
  scaffolded a project called `--help`; `lint`, `migrate:create`,
  `migrate:status` and `migrate:rollback` also wrote to the project.
- CLI: an unknown option is refused with a did-you-mean (`--feilds` →
  `--fields`) instead of being silently dropped, and a value option given no
  value is refused instead of becoming `true` (`--fields`) or being ignored
  (`--every`). `--name=value` works as well as `--name value`.
- CLI: `generate` refuses a name that starts with `-`.
- CLI: `ai --all` installs every context file into the project, as its help
  says; it installed into a folder named `--all` before.
- CLI: `generate crud <Name> --skip-model` scaffolds CRUD around an existing
  model, as in the other frameworks.
- CLI: `migrate:create <desc> --fields name:string` keeps the value with its
  option; it was folded into the migration's description.

## 3.13.151 - 2026-10-15

### Security
- Cross-Origin-Opener-Policy joins the default security-header set (`TINA4_COOP`,
  default `same-origin-allow-popups`). It pairs with a COEP header to unlock
  `SharedArrayBuffer` and WASM threads in the browser.
- S3 storage is a zero-dependency SigV4 client (no @aws-sdk). It now fails loud on a
  missing credential, retries 429/5xx and dropped connections with capped backoff,
  honours `Retry-After`, and keeps the endpoint path prefix.
- CRUD attributes are de-raw'd, the 302 redirect is guarded, CodeQL core and
  property/command-injection findings are cleared, and uploaded files are created
  owner-only (0600).

### Docs
- The README built-in feature count is corrected (55 -> 140).

## 3.13.150 — 2026-10-11

### Dev admin
- The dashboard AI talks to the `tina4 ai serve` gateway on :11435, not a model
  directly; `/__dev/split` serves the shared split-preview asset via a thin route;
  and the Code Landscape metrics bubbles are free to spread (zoom-out + Fit frame
  the layout, was crammed into the viewport). The dashboard metrics scan passes
  `--no-history` so it stops self-reloading. Shipped in the shared SPA bundle.

## 3.13.149 — 2026-10-10
### CRUD
- A CRUD admin page out of the box: `await Crud.toCrud(req, { model: Model })` renders a searchable, sortable, paginated admin screen and registers the model's AutoCrud routes (ADR-0094).
### Migrations
- Startup auto-migration holds a cross-process lock so concurrent boots apply each migration exactly once; the SQLite/Firebird lock file now lives in the system temp dir rather than the tracked migrations folder (#277).
### Dev server
- The dev dashboard and toolbar are reachable from a Docker dev box via `TINA4_DEV_ALLOWED_PEERS`; a viewer the gate refuses gets no toolbar (#279).
- The database layer accepts the `pgsql://` scheme as an alias of postgres (#280).
- A configurable SMTP timeout is reported as a timeout instead of hanging the request (#278).

## 3.13.148 — 2026-10-05
### Sessions
- An anonymous request no longer stores a session. A request that never touches the session leaves no session file behind and sends no `Set-Cookie`, so a crawler or a health check can no longer flood the session store with empty records. A session is written only once the handler actually puts something in it. Cross-framework fix, at parity with Python, PHP, and Ruby.
### AI skills
- `tina4-developer-nodejs` skill `updated_for_version` bumped to track the shipped framework.

## 3.13.147 — 2026-10-05
### Dev MCP tools (fixes #271)
- `database_columns` reads schema metadata so an empty table returns its columns; a missing table returns a clear `table not found` error.
- Tool argument validation returns an actionable `missing/unknown argument` error instead of a raw TypeError; `api_method` now populates `params` and `return`.
- `route_list` entries include each route's `middleware`.
- A new route file added at runtime surfaces a signal.
- Developer skill corrected: per-language hot-reload reality, and `api_method` shown with argument names.

## 3.13.146 — 2026-10-04
### AI skills
- Every skill now opens with a content list (table of contents) and a degrees-of-freedom legend (what is inviolable, what is a default, what is judgement).
- New `tina4-cli` skill documents every `tina4` command and flag and the scaffolding discipline.
- `tina4-maintainer` gains task checklists (PR review, release, installer signing, parity sweep); `tina4-design` split into focused reference files.
- Skills installer now supports one-level-nested references; `install-skills.ps1` re-signed.
### Framework
- No framework code changes - the version bump carries the skills release across all four frameworks at parity.

## 3.13.145 — 2026-10-03

The Api client no longer carries an application-configured header onto a different origin. Credentials travel under many names (`X-Api-Key`, a custom bearer header), not just `Authorization`/`Cookie`, so the cross-origin rule is now a strict keep-list: on a redirect to a different scheme/host/port only content-negotiation and transport headers (`user-agent`, `accept`, `accept-encoding`, `accept-language`, `content-type`, `content-length`) cross; every configured or per-call header is bound to the origin it was meant for and dropped on the hop. A same-origin redirect keeps them. Proven with real two-origin servers, not mocks. The framework still has no required runtime dependencies.

## 3.13.144 — 2026-10-02

HEAD responses are locked to exactly one `Content-Length` on the wire, equal to the length the GET would have sent. A HEAD emitting two differing `Content-Length` headers is malformed (RFC 7230 s3.3.2); a strict proxy (nginx) 502s it while lenient clients show 200. Node already behaves correctly (it wraps write/end early, so every path is covered by construction); this release LOCKS it with a raw-socket conformance test that counts the literal `content-length` lines and asserts a routed HEAD reports the GET length, not 0 - `fetch()` collapses a duplicate header, so only the raw wire shows it. Companion to the tina4-php fix in the same release, where a routed HEAD shipped `Content-Length: 0`. No runtime behaviour change in node. The framework still has no required runtime dependencies.

## 3.13.143 — 2026-10-01

A fresh project's own styling now loads under the strict default Content-Security-Policy. The framework serves `default-src 'self'`, which a browser enforces by refusing every inline `<style>` and `<script>` -- so a new project rendered unstyled with its scripts blocked. The framework now mints one nonce per response, injects it into the `style-src` and `script-src` directives, and stamps it on every inline block it emits, de-inlining the `style=` and `on*=` attributes it used to rely on; a template that needs an inline block stamps `csp_nonce()` on it (ADR-0088, #110). A session's expiry now slides on activity: a read-only request that touched a stored session re-writes the merged record to move the deadline forward, so a request in flight next to a logout no longer loses the wrong state (ADR-0087, #108). Internally, the loop-block watchdog test's readiness probe now waits for a real HTTP response instead of a bare TCP connect, so a port-takeover gap can no longer surface as a `fetch failed` -- a continuous-integration flake fix with no runtime change (#111). The framework still has no required runtime dependencies.

## 3.13.142 — 2026-09-30

A correctness-and-efficiency release. A fragmented WebSocket message no longer arrives in pieces: the frame reader waits for every continuation frame and hands the application one whole message, the way RFC 6455 §5.4 says it should. The queue stops reading the whole shelf when it only wants the next job, and a session that regenerates mid-request remembers to re-send its cookie. The rest is housekeeping the codebase has been asking for - duplicated logic pulled into shared homes, complexity trimmed, and a metrics gate that now refuses to let a regression through.

**Fixes**
- WebSocket fragmentation (#101): a message split across continuation frames is reassembled whole before delivery (RFC 6455 §5.4) - a partial frame no longer reaches the handler on its own.
- Session regenerate (#104): `regenerate()` called mid-request re-emits the session cookie, so the new id reaches the browser. Parity with tina4-php#253.

**Performance**
- Queue claim (#103): the claim SELECT is bounded with `LIMIT 1`, so popping the next job no longer scans the whole pending set (~−65% SCI, carbonah E003).

**Internal**
- Cross-file dedup (#102): shared helpers extracted for duplicated logic across the core, with the lazy-loading barrel ceiling raised to match their new shared homes.
- Cyclomatic-complexity reductions across the flagged modules.

**CI**
- Metrics ratchet (#106): `tina4 metrics --fail-on-regression` wired as a gate with a committed baseline, so a new complexity or duplication offender fails the build (ADR-0002).
- Env contract (#105): `TINA4_TEST_NATS_URL` added to the canonical env set (ADR-0038).

## 3.13.141 — 2026-09-29

A hardening release. A committed symlink is a quiet menace: it breaks extraction on Windows and on Composer-style unpackers, and it hands an attacker a path out of the tree. The sibling `tina4-php` learned this the hard way when 134 absolute symlinks slipped in and broke `composer install` on Windows. Node carries none today, so this guard is preventive parity - it stands at the door of every pull request and refuses to let the first one in. The gate reads `git ls-files`, watches for anything git recorded as mode `120000`, and fails the build with the offending path named. It proves itself first: the self-test stages a real symlink in a throwaway repository, confirms the guard goes red, then confirms it goes green on the live tree.

**CI**
- No-committed-symlinks guard (`scripts/check-no-symlinks.sh`) wired into the doc-drift workflow, with a mutation-proof test (`test/checkNoSymlinks.test.ts`) that stages a real symlink and asserts the guard fails. Parity with the php Windows/Composer fix.

## 3.13.140 — 2026-09-28

The doc-drift gate now stands at the door of every pull request. It reads the live export surface straight from each package barrel, and it fails the build the moment the packaged CLAUDE.md documents a `@tina4` import the code no longer hands out. The ORM CRUD write path stops repeating itself too: one shared SQL composer builds every insert, update and delete, and all six engines route through it.

**Features & refactors**
- ORM CRUD dedup: a single shared SQL CRUD composer (`sqlCrud.ts`) now writes every insert, update and delete, with SQLite, PostgreSQL, MySQL, MSSQL, Firebird and ODBC all routed through it.

**Fixes**
- SQLite path contract (ADR-0086): a Windows drive-letter passes straight through on POSIX, a path that tries to escape its root is refused, and the database directory is created 0775.
- CRUD pluralisation parity: generated crud route names derive from the singular base, so Node lines up with Python, PHP and Ruby.
- Skill docs 90/91: the stale-skill check resolves its paths, and `addGlobal` closures now warn amongst the checks instead of slipping past silently.

**Docs**
- Web Push skill mirrors sync back to the `.claude` canonical, and the tina4-js `rtc.md` fix propagates through.

**CI**
- npm publish is gated behind the protected release environment, with release actions pinned by commit SHA.

## 3.13.139

Outbound requests from the Api client and Web Push are guarded against SSRF: private, loopback and link-local targets are refused unless explicitly allowed (ADR-0084). The development admin surface is hardened -- the health endpoint no longer discloses the framework version outside debug, and development binds loopback by default (ADR-0078). Production refuses to boot with a blank or short HMAC secret so tokens cannot be forged (ADR-0079). Queue reject() dead-letters immediately and size("dead") reports the dead-letter depth (ADR-0022, ADR-0023). Session table first-use is concurrency-safe across every engine. Mail encryption follows the configured TLS/STARTTLS contract (ADR-0071). Log output, driver-install hints and WSDL/mail diagnostics redact credentials and URLs. Publishing is gated behind a protected environment with release actions pinned by commit SHA, and a medium-severity API token-leak path is closed. The framework still has no required runtime dependencies.

## 3.13.138

- Bind HTTP credentials to the configured origin on every transfer path; trust forwarded host and protocol only from trusted transport peers. Gate all development endpoint methods by peer, Host and browser Origin, confine resolved file paths, and validate table identifiers. Preserve the documented MCP transport API-key fallback and health version.

Development credential files are owner-only and refuse symbolic or hard-linked targets.

This release adopts MPL-2.0 with Code Infinity copyright and an optional separate
commercial licence. Previously published releases retain their original licences.

Security and correctness release covering Frond output escaping and sandbox boundaries,
HTTP header and request-body validation, model-field allow-lists, and secret redaction.
Explicit Content-Type headers survive response conversion, binary responses preserve
bytes, and settings loaded from .env are read when used across server entry points.

Database statement semantics, filtered totals, SQL placeholder handling and mapped-field
read-back now follow the shared contracts. MongoDB session connections are reused and
replica-set reply decoding is covered against MongoDB 8. Mail transports verify TLS
certificates and require STARTTLS when configured; broker failures and missing optional
drivers produce actionable errors. GraphQL accepts insignificant commas and limits
writes to declared fields.

Connection pools exclusively lease connections for each operation and transaction,
preventing concurrent dirty reads and writes lost to another transaction’s rollback.
Exhausted pools fail immediately instead of sharing an active connection.

Updated the esbuild development dependency and resolved lockfile to address
reported development-tool security vulnerabilities.

The maintainer skill estimates time from measured agent durations. Release workflows
produce checksum and SPDX inventory evidence and attest the built packages before
publishing. Release Actions are pinned to immutable commits. ISO programme work remains
in progress; this release does not claim certification or conformance.

## 3.13.137

Gemini joins the Ai client as a first-class provider. Set TINA4_AI_PROVIDER=gemini with a
TINA4_AI_KEY and the AI client reaches Google Gemini through its OpenAI-compatible endpoint,
with the same normalised responses, streaming, tool-use, retries and embeddings every other
provider gets and no new dependency. Gemini rides the existing OpenAI wire family, so the
whole provider is a thin alias: the base URL, the endpoint suffix, and the Bearer key.

## 3.13.136

The AI skills learn to build to the user journeys. The tina4-architect skill now maps goals,
user journeys, and system flows with a completeness net before it scaffolds a file (a visible
map marker flags that work while it happens), the developer skills build to those journeys,
and a new tina4-design skill runs the visual-identity chain (brand guidelines plus an
interactive UI guide). Framework fixes: the bundled Swagger UI no longer answers a route miss
with a document that cannot load (#63); and a test proves importing the eager core barrel
pulls in no third-party runtime dependency. Full notes: https://tina4.com/nodejs/36-releases

## 3.13.135

Fix release. An enabled server serves /swagger and /swagger/openapi.json again (they
answered 404 since 3.13.134 because the boot-time gate read a flag that was still false at
the point it was checked). The dev-admin version check returns no version and a reason when
it cannot reach the npm registry (set TINA4_VERSION_CHECK_URL to override), so the toolbar
reports "could not check" instead of a false "up to date". Web Push pads the VAPID private
scalar from createECDH().getPrivateKey() to the fixed 32-byte width, so a leading-zero scalar
no longer yields a malformed key. The vitest-4 test harness and the declaration-build type
config were also repaired. Full notes: https://tina4.com/nodejs/36-releases

## 3.13.134

Feature 140 Web Push is now available with provider-neutral subscription delivery,
native result envelopes, fail-closed configuration, and the documented runtime
configuration. Developer skills now include the Web Push API and configuration
reference for all supported language stacks.

## 3.13.133

Maintainability pass, no behavior changes. Swagger.generate decomposed into cohesive
helpers (Python 64->6, PHP 83->6, Node 52->2 cyclomatic; Ruby already lean) with the
OpenAPI document byte-for-byte identical. Ruby dev-admin handle_request split from a
138-branch dispatcher into per-concern methods (CC 138->11); routes, responses, and
the localhost/auth gate unchanged. Full notes: https://tina4.com/python/36-releases

## 3.13.132

ORM reads return a ModelCollection carrying the query total (ADR-0064): where,
select, find (filter form), all, and with_trashed hand back the page of models AND
the total for the filter, so you paginate without a second query. get_total_records()
/ to_paginate() (Python, Ruby); getTotalRecords() / toPaginate() (PHP, Node). The
total reuses the count the query already ran - zero extra queries. Python's
where(..., with_count=True) tuple is removed; PHP's return type changes from a bare
array to an array-compatible ModelCollection object (toArray() escape hatch). Also:
the dev server binds dual-stack loopback so localhost works on Windows; the dev-admin
agent chat surface is removed and the dashboard no longer self-reloads; Firebird DDL
no longer reads a row count and Firebird adapters close cleanly on GC (Python); the
Valkey session handler subclasses Redis and shared fetch/execute/Frond loops are
hoisted (behaviour unchanged). Full notes: https://tina4.com/python/36-releases

## 3.13.131

AI skills for a global team: plain English, short replies, effort matched to the
task, ask-before-guess, and a grounding fallback for tools without the coder server.

## 3.13.130

AI skills discipline pass: objective on ideas (disagree when a design is weak),
claim only what was verified, and chat instead of narrate.

## 3.13.129

tina4 generate model stops silently pluralising a reserved-word table. It prints a
note and offers --table-name, so a downstream route or query does not fail with no
clue the table was renamed.

## 3.13.128

tina4 lint: one command runs the project linter (ruff, phpcs, rubocop, or eslint),
installs it as a dev dependency on demand, and falls back to a zero-dependency syntax
baseline with --no-install.

## 3.13.127

A bare TRUE or FALSE now reaches SQL Server and Firebird as 1/0 in every framework.
Node, PHP and Ruby had skipped the boolean translation on SQL Server, and Ruby on
Firebird too.

## 3.13.126

The fake-data seeder reads the column name: a products.name column fills with product
names, not person names.

## 3.13.125

Scaffolded migrations apply on every engine. tina4 generate migration wrote
SQLite-only DDL (TEXT, REAL, CREATE TABLE IF NOT EXISTS); the generators now emit
engine-correct types so a migration runs on Firebird and the rest.

## 3.13.124

The database session backend works on Firebird in all four frameworks, with a
session-engine test in each so the gap cannot reopen.

## 3.13.123

tina4 generate queue <topic> returns the generate_v1_1 envelope: edit_hints[] naming
the handler line to fill and next[] naming what to run after.

## 3.13.122

The default Content-Security-Policy (default-src 'self') no longer fails silently:
when an app relies on something the policy blocks, the framework surfaces it instead
of leaving a blank page.

## 3.13.121

Every migration surface speaks the ADR-0063 generate_v1_1 envelope - the CLI
migrate:create, the MCP migration_create, and the rest, not just tina4 generate
migration. Adds a pre-tag release guard.

## 3.13.120

Scaffolding envelope v1.1 (ADR-0063): every tina4 generate verb reports what to edit
next and what to do after, not just where files went. Introduces the tina4-architect
skill.

## 3.13.119

Version-parity bump. No Node framework code changes; the version
aligns with:

- tina4-php 3.13.119 which ships @MichaelC8E's skill-repair PR
  (tina4-php#205), @cwvermaak-codeinfinity's Messenger AUTH/STARTTLS
  negotiation fix (tina4-php#204), and my ImportHelper autoload
  non-throw fix (regression from 3.13.117 where the last-resort
  spl_autoload_register callback threw and broke class_exists()).
- tina4-ruby 3.13.119 which ships @MichaelC8E's skill-repair PR
  (tina4-ruby#44) and my CLAUDE.md footer bump.
- tina4-python 3.13.119 as a version-parity bump.

Node has no equivalent ImportHelper autoload defect (the exports
wildcard on @tina4/core throws only when the missing module is
imported, not from an autoload callback that class_exists() might
trigger) and no equivalent skill-file corruption from the same
cp1252 round-trip (the Node skill repair from @MichaelC8E landed in
3.13.118 as PR #60 / 2b3f9a277).

## 3.13.118

Skill repair by @MichaelC8E (#60, merged as 2b3f9a277) plus a
version-parity bump alongside the tina4-python regression fix
landing in this same version.

### Skill file repairs (#60)

Three defects fixed across the three skill trees this repo carries
(`.claude/skills/`, `.agents/skills/`, `.cursor/skills/`):

- The Codex and Cursor copies of `tina4-maintainer` were UTF-8-with-BOM
  with both em dashes replaced by the cp1252 round-trip
  `c3 a2 e2 82 ac e2 80 9d`. Corruption sat inside the `description`
  frontmatter (the text that decides when a skill triggers), and the
  BOM sat in front of the opening `---` (which some frontmatter
  parsers reject outright). All eight tracked copies across the
  language ports were byte-identical, so every diff-based check
  reported them clean.
- Two shared files had gone stale against canonical in tina4-python.
  `.claude/skills/tina4-js/SKILL.md` was 88 lines behind and missing
  the entire "Which flow? IIFE spike vs scaffold" section.
  `.claude/skills/tina4-maintainer/references/subsystems.md` still
  claimed `websocket` is NOT a top-level `tina4_python` export (it
  IS; the subpackage is a callable module forwarding to
  `core.router.websocket`).
- The Codex and Cursor copies of `tina4-developer-nodejs` were
  around 60 lines behind `.claude`, and shipped none of the seven
  `references/` files their own SKILL.md cites. Every Codex and
  Cursor user was reading a skill that pointed at documents which
  were not there, including a broken image embed.

### Version-parity

- Framework code unchanged in Node for 3.13.118. The version bump
  matches the tina4-python 3.13.118 regression fix
  (`_import_helper.py` pre-import defect fixed by Michael's
  tina4-python#124 -> 79c9ecdf0) so all four backends carry the
  same version.
- tina4-php and tina4-ruby also bump to 3.13.118 as parity. Their
  parallel skill-repair PRs (@MichaelC8E's tina4-php#205 and
  tina4-ruby#44) sit in the runner queue behind the tina4stack
  Actions backlog and will land in 3.13.119.
- tina4-php#204 (@cwvermaak-codeinfinity's Messenger AUTH/STARTTLS
  negotiation fix) is also queued and will ship in 3.13.119.

## 3.13.117

Agent-experience release. Two paired features (import-hint fallback +
generate-resolution transparency) attack the same defect class: the
framework silently transforming input, then failing downstream with a
message that never names the transformation. See ADR-0062.

### Import-hint fallback on @tina4/core (weaker parity, browsable list)

- `packages/core/package.json` gains an `exports` map with named
  subpaths (`./router`, `./orm`, `./frond`, ...) plus a wildcard tail
  `"./*": "./dist/_missing.js"` that catches unknown subpaths.
- New `packages/core/src/_missing.ts` throws with a browsable list of
  the real subpaths from the same package's exports (parsed at throw
  time from `package.json` next to the module).
- Node's ESM wildcard resolver does NOT pass the requested subpath to
  the target file, so the hint cannot say "did you mean 'router'?"
  the way Python, PHP and Ruby can. It lists the real subpaths so the
  reader can pick. ADR-0062 documents this as an accepted asymmetry.
  TypeScript users get a compile-time "Cannot find module" from tsc
  regardless.
- Only @tina4/core carries the wildcard for this release. Extending
  to @tina4/orm, @tina4/swagger, @tina4/frond, @tina4/cli is a
  follow-up.
- 17 real-subprocess assertions cover positive-happy, negative-hint,
  negative-no-match, masking-gate, and typecheck parity.

### Generate-command resolution transparency

- `tina4nodejs generate model|route|migration|middleware --json`
  emits a versioned envelope on stdout, matching the `generate_v1`
  contract advertised in `commands --json`.
- `--dry-run` computes resolution WITHOUT writing files. Composable
  with `--json`.
- Bare invocation prints a human-readable resolution block to stderr
  naming every transformation, path and warning; files are written
  as before.
- Introduced `SQL_RESERVED_TABLE_NAMES` and `pluralizeReserved` in
  `packages/cli/src/commands/generate.ts` mirroring the Python master.
  `generate model Order` now surfaces the "auto-pluralized"
  transformation and names the `--table X --quote` override flag
  (parsed; the quoted-identifier ORM mode it opts into is tracked at
  tina4-python#123 for a follow-up).
- `commands --json` gains `"resolution_contract": {"version": "1",
  "envelope": "generate_v1"}` in `packages/cli/src/bin.ts`.
- 47 real-subprocess + in-process assertions.

Side-fix surfaced by the new reserved-word policy:

- `generate auth` had two hard-coded `SELECT ... FROM user WHERE ...`
  literals in the register/login templates. With `user` now on the
  reserved list, the generated `User` model's `tableName` becomes
  `users` and the SQL 500'd. Both literals fixed to `FROM users`;
  the coemits test suite catches this end-to-end.

Parity: tina4-python, tina4-php, tina4-ruby ship the same two
features in 3.13.117 through their language-native mechanisms.

## 3.13.116

External PR bundled + version-contract test hardening. Bundles
Michael Coetzee's ServiceRunner.stop() cooperative-instance-stop
port and the parseCliManifest helper against stdout pollution.

### #58 ServiceRunner.stop() cooperates with class-based services

Port of tina4-python #118 by @MichaelC8E. Before this, `stop()` only
flipped `context.running = false` on the ServiceContext. A
`Tina4Service` subclass whose `run()` loops on `shouldStop()` never
exited because `shouldStop()` reads a different flag on the instance,
which the runner never touched. The registry entry already stashed
the instance (via `registerService()`), so the fix routes through it.

- `packages/core/src/service.ts`: `stop()` iterates registered
  services and calls `instance.stop()` before flipping
  `context.running`. Wrapped in try/catch so one misbehaving
  instance can not strand its siblings.
- `test/service.test.ts`: real subclass loops on `shouldStop()`,
  registered via `ServiceRunner.registerService()`, then
  `ServiceRunner.stop("name")` asserts the loop exited before
  the join. Michael's local run: 56 passed, 0 failed.

Merged as ead390c76 on v3. CI green on the PR: test suite (11m54s),
firebird, image boots, snyk. Parity with tina4-python #118,
tina4-php d990d620, tina4-ruby c7ad16e landing in the same version.

### Version-contract test hardening

- `test/_parseCliManifest.ts`: exported helper that locates the
  first `{` in child stdout before JSON.parse, and throws a
  descriptive Error carrying a 400-char stdout slice when the
  payload is missing or malformed. The `_` prefix is the runner's
  convention for helpers that are NOT collected as suites.
- `test/commandsManifest.test.ts`: subprocess env sets
  `NODE_NO_WARNINGS=1` so a runtime deprecation warning cannot leak
  to stdout; both JSON.parse call sites (handler and subprocess)
  route through parseCliManifest so a parse failure surfaces the
  actual stdout instead of a bare SyntaxError.
- `test/parseCliManifest.test.ts`: 4 regression cases (2 positive,
  2 negative). Positive proves noise-prefixed stdout still parses.
  Negative proves no-JSON and malformed-JSON throw with the
  context and the actual stdout slice in the message.

Parity: sibling Python / PHP / Ruby fixes landing alongside for the
same defect class.

## 3.13.115

Targeted bug fix in the dispatch layer plus the shared skill update.
No AI/streaming changes in this release.

### #56 — bundler-renamed handler args mapped to the wrong object

A route handler declared as `async (req2, res) =>` (or any bundler-
renamed / minified first parameter name — `_a`, `$0`, `a`) had its
first argument silently bound to the Response, so every POST body
read as empty. The arg mapper only matched the literal names `req`
and `request`; any other first-arg name fell through to `return res`.

- Arg-mapping logic is now the exported `resolveHandlerArgs()` helper
  in `packages/core/src/server.ts` with a positional-fallback branch.
- Positional fallback: any name not resolved as a route param, `req`
  or `request`, or `res` or `response` binds by position — first
  unmatched name gets the request, the rest get the response.
- By-name resolution still wins over positional; route params still
  take priority.
- Regression test `test/bugfix-56-bundler-arg-mapping.test.ts` covers
  named, bundler-renamed, minified, route-param-priority, zero-arity,
  three-unmatched, and res-alias cases. No mocks — the helper
  receives real request/response identities and equality checks tell
  which one bound where.

### Skill: full-stack project layout

- `.claude/skills/tina4-developer-nodejs/SKILL.md` gains a Project
  layout section that codifies the full-stack paradigm — never
  pollute the root with source, split into `backend/` and `frontend/`
  with per-side `plan/` folders, ask the backend framework before
  scaffolding. See tina4-nodejs#59.

## 3.13.114

Feature: the tool loop closes. `Ai.chat` now sends tool declarations and
carries tool-result turns back on the next turn, provider-neutrally.
ADR-0061.

### AI tool loop (send + return path, provider-neutral)

- `Ai.chat(messages, { tools: [{name, description, parameters}] })` declares
  the tools the model may call. `parameters` is a JSON Schema object,
  passed through unchanged. Translated per provider on the outbound body:
  OpenAI/local as `[{type:'function', function:{name, description, parameters}}]`;
  Anthropic as `[{name, description, input_schema}]` (`parameters` renamed).
- `Ai.chat(messages, { toolChoice })` picks how the model chooses a tool.
  Four values — `'auto' | 'none' | 'required' | {name: 'x'}` — translated
  per ADR-0061's table. `'none'` on Anthropic (which has no "none" mode)
  omits the tools list entirely; the model cannot call what it cannot see.
- `Ai.chat` accepts a tool-result turn in either provider's form:
  * OpenAI-style: `{ role: 'tool', tool_call_id, content }`.
  * Anthropic-style (a user turn): `{ role: 'user', content:
    [{ type: 'tool_result', tool_use_id, content }] }`.
  Whichever the caller sends, the client normalises to the current
  provider's expected shape. An agent loop written against the Tina4
  surface never has to fork on `TINA4_AI_PROVIDER`. Malformed tools /
  tool-result parts raise `AiConfigError` before any request is sent.
- Streaming aggregator (ADR-0060) is unchanged; the receive side now
  composes with the send side into a full agent-loop round trip.

### Types

- New `AiToolDeclaration` and `AiToolChoice` type exports on `@tina4/core`
  (renamed the tool-declaration type off the `AiTool` name to keep clear
  of the existing AI-coding-tool installer type on the same package).
- `ContentPart` extends with `{ type: 'tool_result', tool_use_id, content }`.
- `AiMessage` is now a discriminated union: the three chat roles carry
  string or parts content; the new `tool` role carries `tool_call_id` +
  string content.

### Tests

- `test/aiClientContract.test.ts` extended with 14 new invariant cases
  (13 required by the fixture; one extra negative-validation lock-in),
  driven against a real `http.createServer` fixture that echoes tool
  bodies and streams full OpenAI + Anthropic agent-loop round trips.
  35 / 35 pass, real sockets, no mocks.

## 3.13.113

Feature: typed streaming events, multimodal AI content, and reusable
`Api.stream*` primitives. ADR-0060.

### Api streaming primitives (new)

- `Api.streamBytes(path, opts?)` yields the raw response body chunks in
  transport order, ending on EOF and throwing on transport failure or
  non-2xx status. No JSON decoding, no framing.
- `Api.streamLines(path, opts?)` yields UTF-8 lines split on LF or CRLF,
  buffers a multibyte codepoint across chunk boundaries, and yields a
  trailing line without a terminator on EOF.
- `Api.streamSse(path, opts?)` yields `SseEvent {data, event?, id?, retry?}`
  records with the WHATWG SSE parsing rules — multi-line `data:` fields
  concatenated with `\n`, `:` comment lines ignored, blank lines act as
  boundaries. `data:[DONE]` is delivered as an ordinary event.
- New `StreamOptions` (`method`, `body`, `headers`, `contentType`,
  `timeout`, `connectTimeout`), new `ApiStreamError` type, and exported
  helper functions `parseLineStream` / `parseSseStream` so `Ai.chat`
  streaming shares one framer per language.
- Env vars: `TINA4_API_TIMEOUT` bounds total stream duration,
  `TINA4_API_CONNECT_TIMEOUT` bounds just the connect + headers phase.
  Explicit `opts` fields win. Closing the iterator early destroys the
  socket promptly — no leaked connections.

### Ai.chat streaming — typed events (BREAKING)

- `Ai.chat(stream: true)` now returns `AsyncGenerator<AiEvent>` where
  `AiEvent` is `{type: 'text_delta', text}` | `{type: 'tool_call', id,
  name, args}` | `{type: 'done', finishReason, usage?}` | `{type: 'error',
  message, code?}`. Text deltas arrive per chunk (typewriter UX);
  tool_calls are aggregated per index / content block and emitted once
  when the args JSON parses cleanly; done fires exactly once after all
  deltas; error replaces done on mid-stream failure.
- OpenAI-style `tool_calls[i].function.arguments` fragments are buffered
  per index; Anthropic-style `input_json_delta` under a `content_block_start`
  tool_use block are buffered until `content_block_stop`.
- The stream framer is `Api.parseSseStream` — the same symbol that
  `Api.streamSse` uses, so a fix to SSE handling lands in one place.
- Migration: `for await (const chunk of stream)` becomes
  `for await (const event of stream) if (event.type === 'text_delta') ...`.
  Pre-1.0 API, no shim (ADR-0060 rule 7).

### Ai.chat multimodal content

- `message.content` accepts `string` OR `ContentPart[]` where each part
  is `{type: 'text', text}` or `{type: 'image', source}`. `source` is
  either a `data:<media_type>;base64,<payload>` URI or an `https://`
  URL.
- Providers get their native shape: OpenAI/local emit
  `{type: 'image_url', image_url: {url}}`; Anthropic emits
  `{type: 'image', source: {type: 'base64', media_type, data}}` for data
  URIs and `{type: 'image', source: {type: 'url', url}}` for https.
- Malformed parts (unknown `type`, missing `text`/`source`, wrong scheme,
  empty part list) raise `AiConfigError` before any request goes on the
  wire.

## 3.13.108

Bug fix (dev mode only, no production impact). `tina4 serve` served every static
`.html` file over the 1024-byte gzip threshold **corrupt**, and browsers refused
the page outright with `ERR_CONTENT_DECODING_FAILED`. `static.ts` gzips an
eligible file and sets `Content-Encoding` before calling `res.raw.end()`, but
that `end()` is the dev-toolbar wrapper, which saw `text/html`, read the gzip
bytes back as UTF-8 to splice the toolbar in, and turned the `1f 8b 08` magic
into `1f ef bf bd 08`. The wrapper now leaves an already-encoded body alone,
matching the guard `dispatchPipeline.ts` already applies to the sibling
double-gzip case. It hid because curl sends no `Accept-Encoding` by default and
so never took the broken path — only a browser did.

## 3.13.107

Feature: RBAC role and permission guards (parity across all four frameworks).
`role(...)` / `can(...)` route guards read the cryptographically-verified JWT
`roles` / `permissions` claims — OR within a guard, AND by stacking guards, with
granted-side wildcards (`posts.*`, `*`) and a legacy singular `role` claim coerced
to a list. A guarded route implies auth: no or invalid token → 401, authenticated
but unauthorised → 403; the handler never runs on a miss. Feature 138 / ADR-0058.

## 3.13.105

Bug release. Route inspection stops touching the app; Firebird's migration
ledger tolerates whatever case the driver hands back; PHP loses a colon-in-
filename that broke Windows checkouts.

### Route inspection scans, never boots

- `tina4 routes` now walks canonical route files and never executes the
  application entrypoint or starts the server. Feature 115 / ADR-0058.
- Fixes the case where `tina4 routes --override` would boot the app on the
  same port and kill whatever process was already holding it (tina4-python
  issue #104).

### Firebird migration ledger is case-agnostic

- `tina4_migration` reads and writes work regardless of the case the
  Firebird driver returns for the `migration_name` column.
- Uses the atomic sequence table pattern already in place for other engines.

### Runner prints its summary even when stdout is a pipe

- `test/run-all.ts` now sets `process.exitCode` instead of calling
  `process.exit()`. Previously a piped run (`npm test | tee`, a backgrounded
  run, or CI log capture) would truncate the tail of stdout under load and
  drop the `Grand Total` summary line -- the run looked wedged even though
  it had actually finished. Real regression at `test/runnerExitFlush.test.ts`
  (two live node processes over a real OS pipe, no mocks).

### Queue and ORM audit bugs closed

- **`Model.clear_cache()` cascades to `db.cache_clear()`.** Under both
  `TINA4_AUTO_CACHING=true` and `TINA4_DB_CACHE=true`, a manual `clear_cache()`
  used to leave the DB-layer cache holding stale rows (PY-06-22).
- **`Queue.retry()` revives every dead letter.** The no-arg form used a
  generator inside `any(...)` and short-circuited after the first success.
  Now materialised so all N dead letters revive (PY-12-04).
- **`Job.retry()` unlinks the dead-letter file.** Iterating `dead_letters()`
  and calling `.retry()` on each used to leave the failed directory carrying
  every revived job, so the next `dead_letters()` call re-reported them
  (PY-12-05).
- **MongoDB `retry_job(id)` searches the dead-letter namespace by data.id,
  deletes the DL doc, and upserts the original back to pending.** The old
  filter `{_id, self._topic, "failed"}` could never match a dead letter.
- **MongoDB `purge(status)` returns `deleted_count`, honours every status, and
  routes dead/failed/dead_letter aliases to the `.dead_letter` namespace.**
  Previously returned None and only handled `pending` — via `clear()`, which
  nuked every doc under the topic regardless of status.

### Test-harness fixes

- **SIGTERM port probe checks both interfaces.** The graceful-shutdown test
  probed only `0.0.0.0`; on macOS with the framework's default `127.0.0.1`
  listener holding the port, that bind succeeded and the pre-assertion
  concluded the port was free. Now probes both interfaces.
- **MySQL connect-timeout assertion parses the reported elapsed via regex**
  and checks it against the configured bound instead of the outer clock;
  mysql-connector's post-abort cleanup adds ~0.7s that the two stopwatches
  legitimately disagreed on.
- **AI installer tests sandbox `HOME` per-test.** `install_context()` writes
  the global skills bundle to `Path.home()/.claude/skills` by design; in the
  test suite that raced other tests and hit stale root-owned files from prior
  sudo runs. `monkeypatch.setenv("HOME", ...)` redirects the global install
  to a throwaway dir.

### Developer skills — announce and 💩

- **Announce before you act.** All four framework developer skills now
  instruct: say what you are about to do in one line before doing it —
  Plan / Next / Done. Never write more than two files between announcements.
  Never run a schema migration, install a dependency, or edit the boot file
  without a preceding "About to:" line.
- **💩 stale-skill detection.** All four framework developer skills gained
  `updated_for_version: 3.13.105` in the frontmatter and a self-check that
  compares this to the latest published skill version at
  `https://tina4.com/skills/<name>/version` (never against the project's
  framework version — the framework version is the developer's call). If a
  newer skill is available, 💩 rides beside 🤖 on every reply plus a one-time
  update instruction.

### Doc parity

- `Queue.size()`, `Queue.failed()` and `Queue.dead_letters()` gained matching
  in-source docstrings across Python, PHP, Ruby and Node: `size("failed")` /
  `size("dead")` / `size("dead_letter")` are aliases for the dead-letter
  count (== length of `dead_letters()`); `failed()` lists retryable-but-
  attempted jobs, counted under `size("pending")`, NOT `size("failed")`.

## 3.13.103

### Metrics reports what it can prove

- Require signed Tina4 client 3.8.76 for the native metrics handoff.
- Expose `has_referencing_test` as a source-reference signal. It does not claim
  that a test ran or that coverage exists.
- Fail when the native client is stale instead of falling back to a second
  framework-owned analyser.

### Frond stays stable and gets smaller

- Split expression parsing and evaluation into focused internal steps.
- Preserve public APIs and the shared 84-case expression corpus across all four
  languages.

### One client starts every project

- Lead framework skills with `tina4 init` and `tina4 serve`.
- Keep scaffolding guidance visible and separate runtime dependencies from
  language extensions.

### Release integrity

- Align source, runtime, package, lockfile, and AI-facing guide versions.
- Reject a release tag that does not match the source package version before
  any registry publish begins.

+## 3.13.101

### Breaking: metrics has one owner

- Remove the framework `metrics` command and local quick census. Use the native `tina4 metrics` CLI.
- Keep dev-admin metrics as a thin `/metrics/full` and `/metrics/file` JSON handoff to that CLI.

### App-facing AI client

- Add zero-dependency `Ai.chat`, `Ai.complete`, and `Ai.embed`.
- Support local/OpenAI-compatible, OpenAI, and Anthropic chat providers.
- Normalize chat responses, stream ordered deltas, and preserve embedding cardinality.
- Fail closed on missing hosted-provider keys, verify TLS, redact sensitive failures, and
  distinguish bounded connection and total-request timeouts.
- Retry only transient connection, HTTP 429, and HTTP 5xx failures, never a partial stream.

## 3.13.100

### Breaking: Frond instance extensions stay local

Calling `addFilter`, `addGlobal`, or `addTest` on a Frond instance now changes
that renderer only. Register on `Frond` itself when every later instance must
inherit the extension.

- Reject a second `{% extends %}` tag instead of replacing the first parent without warning.
- Preserve nested root blocks through a depth-aware final substitution pass.
- Bound template, fragment, and expression caches, with TTL sweeps for stale entries.
- Retry transport and transient HTTP failures during AI skill downloads; do not retry permanent 4xx responses.
- Activate the tina4-js skill for `tina4js` and `Tina4 JS` spellings as well as `tina4-js`.
- Keep the root package, five published workspaces, npm lockfile, and AI-facing guide on one version.

## 3.13.99

### Breaking: `req.params` is route-params-only

Client input now lives only in `req.query` and `req.body`; `req.params` holds route params
and nothing else, closing a param-pollution surface in the other three frameworks. A
malformed JSON body returns the raw string it failed to parse; an empty body returns `null`.

**Migration.** Replace any `req.params[...]` read of a client-supplied value with
`req.query[...]` or `req.body[...]`.

### Breaking: `Log.warn` is removed, use `Log.warning`

The shared logger conformance runner settled on one name per level across all four
frameworks. Node's `Log.warn` alias is removed; `Log.warning` is the only spelling now. Node
also gains `TINA4_LOG_FILE_LEVEL` (the file sink's level, independent of the console's
`TINA4_LOG_LEVEL`; additive, defaults to `ALL`), and env vars now resolve once at startup
instead of being re-read on every call.

**Migration.** Rename every `Log.warn(...)` call site to `Log.warning(...)`.

### Breaking: `Database.executeMany()` returns one aggregate result

`Database.executeMany()` used to loop per row and return an array of one result per row. It
now delegates once through `adapterExecuteMany()` and returns a single aggregate
`DatabaseResult`, matching `insert`/`update`/`delete`. The rewiring also fixed
`CachedDatabaseAdapter`, which had no `executeManyAsync` passthrough (so a standalone
`executeMany` against any network adapter threw), and `SQLiteAdapter`, whose `executeMany`
issued an unguarded raw `BEGIN`.

**Migration.** Replace any code iterating the old per-row result array with a read of the
single aggregate `DatabaseResult`.

### Breaking: security headers, CSRF, and the dev server default on

`Content-Security-Policy: default-src 'self'` and the other security headers now emit by
default (relax with `TINA4_CSP`; HSTS on HTTPS via `TINA4_HSTS`). The CSRF `403` body is
unified to `{error, code, message, status}`, where Node used to send
`{error: "CSRF_INVALID"}`. `TINA4_CSRF=true` now actually attaches the CSRF middleware, and a
blank `TINA4_SECRET` fails closed instead of minting a forgeable public-default token. The
dev server binds `127.0.0.1` by default (`TINA4_HOST=0.0.0.0` to expose it), refuses a
cross-origin `/__dev` mutation, never serves `.env` through the file endpoints, and now
honours `TINA4_PUBLIC_DIR`.

**Migration.** Set `TINA4_CSP` if you depend on inline scripts or a third-party CDN. Set
`TINA4_HOST=0.0.0.0` if you need the dev server reachable from another machine.

### Breaking: Mongo, Firebird, and MSSQL footguns closed

An unparseable/unsupported MongoDB WHERE now raises instead of silently matching every
document (a DELETE/UPDATE with no WHERE is rejected); `truncate()` on Mongo now actually
empties the collection. MSSQL pagination no longer uses `TOP` for page one; it uses
`OFFSET`/`FETCH` like the other three. `node-firebird` moves from a devDependency to an
optionalDependency of `@tina4/orm`, so it installs only when you use Firebird.
`handle.stop()` on a background task now returns a boolean instead of `void`. Frond
`{% include %}`/`{% extends %}`/`{% import %}` now raise on a path that escapes the templates
directory.

**Migration.** Add an explicit WHERE to any Mongo query relying on the old match-all
fallback, or call `truncate()`. Run `npm install` after upgrading so the Firebird driver
installs correctly if you use it.

### Breaking: ORM relationships, validation, and AutoCrud parity fixes

**Declarative relationships now function and lazy-load.** A field declared with
`type: "foreignKey"` never attached its accessors before; only the imperative
`post.belongsTo(Author, "author_id")` form worked. Both work now. `toDict()` now includes an
imperatively-loaded relation that used to be silently omitted whenever the table name
differed from the lowercased model name, and logs a warning instead of dropping a declared
relation that was not eager-loaded. The imperative `hasMany` cap changes from a silent 100 to
the whole result set. AutoCrud PUT now validates the request body (was create-only): an
update with a type/length/pattern/required violation now gets a `422`, and the `isUpdate`
partial-update mode no longer requires unrelated fields. The regex validation message becomes
`"does not match the required format"`. `createTable()` injects `is_deleted` for a
soft-delete model automatically. AutoCrud never accepts `is_deleted` or a client-supplied
primary key in the write body.

**Migration.** A PUT that previously skipped validation may now fail with `422`. A relation
Node used to silently drop from `toDict()` now appears, or logs a warning.

### Breaking: migrations, response, and dev-tooling fixes

`rollback` is fail-safe now; a missing `.down.sql` file or a failed down script raises and
leaves the `tina4_migration` ledger row in place. **The `tina4 migrate` CLI now runs the same
ORM `migrate()`** (transactional, a robust `;` split, Firebird/MSSQL idempotency skips),
replacing its own naive `split(";")` re-implementation. Responses gzip-compress when
eligible; the static-file ETag format is unified to `W/"<size>-<mtime>"` across all four
frameworks. A `403` now returns a real negotiated body, where it used to return a bare empty
body. The OpenAPI spec now includes routes registered or hot-reloaded after boot, where it
used to freeze at a boot-time snapshot; the Swagger UI CDN default moves to jsdelivr, off
unpkg. A route group's prefix join is normalized. `TestClient` now dispatches through the
real request pipeline instead of short-circuiting around it; `sessionAutoStart` now uses
`appendHeader` so a route-set cookie is no longer clobbered. The banner and health check
report the real framework version instead of `0.0.0`. The inline `tests()` descriptor
builders are renamed `assert*` -> `expect*`.

**Migration.** Rename any `assert*` descriptor call to `expect*`. A test leaning on
`TestClient`'s old short-circuit behaviour may see a different, correct, outcome now.

### Fixed: route path literal-parenthesis 404

`router.ts`'s `compilePattern()` interpolated a literal path segment unescaped, so a route
like `/products/(sale)` 404'd because `(`/`)`/`.` compiled as regex syntax. Only `{param}`
becomes a capture group now.

### Breaking: `toPaginate()` is the seven-key envelope and `.count` is the true total (3.13.96)

Feature 18, ADR-0043. MEASURED 2026-08-05 across all four frameworks on a real
250-row table read with limit=20 offset=40 (page 3 of 13); Node emitted 13 keys,
the worst of the four, and diverged on the values.

- `DatabaseResult.toPaginate()` now takes NO arguments and derives every field
  from the query that ran. Passing any argument RAISES: a `DatabaseResult` holds
  no connection, so an argument could only re-slice rows already in memory and
  report `total_pages` for pages it can never reach. To read page N, FETCH it —
  `db.fetch(sql, params, perPage, (N - 1) * perPage).toPaginate()`.
- The envelope is EXACTLY seven snake_case keys — `records, total, page,
  per_page, total_pages, limit, offset`. Dropped: `data`, `count`, `perPage`,
  `totalPages`, `has_next`, `has_prev` (a JSON key is data, so it stays
  snake_case even though the method name is camelCase).
- `.count` / the envelope `total` is the TRUE total for the filter (a `COUNT(*)`
  probe), NEVER rows-returned, on BOTH read paths that build a `DatabaseResult`:
  `db.fetch()` (already probed) and now `QueryBuilder.get()`, which left `count`
  at rows-returned — diverging from `db.fetch()` AND from Python/Ruby, whose
  `get()` routes through `fetch()`. The probe runs only when a limit was applied.

**Migration.** A caller reading `.count` (or `toPaginate().total`) as the number
of rows a limited query returned must now read it as the filter's true total —
use `records.length` for the page size. Replace `toPaginate(page, perPage)` with a
fetch of that page followed by an argumentless `toPaginate()`. Consumers reading
`data`, `count`, `perPage`, `totalPages`, `has_next` or `has_prev` off the
envelope must move to the canonical seven keys.

### Breaking: Messenger read/send shapes move to the cross-framework contract (3.13.96)

MEASURED 2026-08-06 across all four frameworks against a live GreenMail. Node was
the outlier on each of these; every one now matches the Python reference.

- `send()` carries `{ success, message, id }` on BOTH paths. On failure `id` is
  now present as `null` (it used to be OMITTED), so a caller reading `result.id`
  gets one shape from the success and failure branches. `SendResult.id` is now
  `string | null` and required.
- `inbox()` items are exactly `{ uid, subject, from, to, date, snippet, seen }`,
  `date` is ISO-8601 (was the raw RFC-2822 header), and `snippet` is now real
  decoded, tag-stripped body text (it was ALWAYS `""`, a header-only fetch).
- `read()` returns `date` as ISO-8601 and gains `attachments` (an
  `ImapAttachment[]` of `{ filename, contentType, size }`, empty when none).
- `deleteMessage(uid, folder?)` is renamed to `delete(uid, folder?)` (the one
  cross-framework name). `deleteMessage` stays as a DEPRECATED delegating alias
  for one release.
- New: `markUnread(uid, folder?)` and `sendTemplate(to, subject, template, data?)`
  (renders a Frond template string and sends it as HTML).

**Migration.** A caller that read `result.id` on a failed `send()` must now expect
`null` rather than `undefined`. Persisted `inbox()`/`read()` items that stored
`date` as an RFC-2822 string, or relied on `snippet` being empty, should be
re-read. Replace `messenger.deleteMessage(...)` with `messenger.delete(...)`
before the alias is removed.

### Changed: Swagger/OpenAPI document moves to the reference shape (3.13.96)

MEASURED across the four frameworks; Node moved to the Python reference.

- `components.schemas` is keyed by the model CLASS name (`Item`), not the
  tableName (`items`), so a generated client gets `class Item`. The POST/PUT
  request-body `$ref` resolves to the same class-name schema.
- `info.version` defaults to `1.0.0` (was `0.0.1`) and `info.description` to `""`
  (was a canned sentence). `TINA4_SWAGGER_VERSION` / `_DESCRIPTION` still override.
- A model write documents ONLY `200` with the resource schema. The unconditional
  `422` and the inferred `201` are dropped (both were fiction on a path-inferred
  write); `401` is still added when the route is secured. An explicit
  `meta.responses` is honoured and never clobbered.
- `operationId` preserves leading underscores, so `/__health` -> `get___health`
  and `/health` -> `get_health` are distinct instead of colliding to
  `get_health` + a registration-order-dependent `_2`.

**Migration.** A generated client keyed off the tableName schema name, or reading
`info.version` as `0.0.1`, or branching on a documented `201`/`422` from a model
write, must be regenerated against the new document. Runtime behaviour is
unchanged (the auto-CRUD POST still returns `201`/`422` at runtime; only the
documented response set changed).

### Breaking: `uid` from the Messenger IMAP reads is now a real IMAP UID

`inbox()`, `search()` and `unread()` returned an IMAP **sequence number** in the
field named `uid`, and `read()` / `markRead()` / `delete()` addressed messages by
that same sequence number. They now use the UID form of every command.

MEASURED against live GreenMail. Before an expunge the two numberings are
identical, which is why this survived every existing contract suite:

    send P1 P2 P3     by sequence {1:P1, 2:P2, 3:P3}   by UID {1:P1, 2:P2, 3:P3}
    expunge P1        by sequence {1:P2, 2:P3}         by UID {2:P2, 3:P3}

After that expunge P3 is sequence number 2 and UID 3. Reported for that same
message: python `'2'`, node `'2'`, php `'3'`, ruby `3`. So two of the four
frameworks were handing back sequence numbers.

**Why it matters.** A sequence number renumbers whenever ANY client expunges, so
an id stored today addresses a different message tomorrow - no error, no crash,
just the wrong message. Each framework was internally consistent (reading back by
its own reported id worked), which is exactly why four independently-written
contract suites all passed while two were wrong.

**Migration.** Any `uid` persisted by a previous version must be discarded and
re-read. Those values were never stable - an expunge by any client already
invalidated them - so there is nothing to convert. Values read from this version
onward are stable for the life of the mailbox (IMAP UIDVALIDITY aside).


This file is deliberately NOT a copy of those notes. Duplicating them is exactly how a
changelog rots into claiming a version that was never cut, so this file records only
UNRELEASED work. When a version ships, its notes go to the release notes above.

### Fixed (the object sort spelling threw on the fallback, ADR-0036)

`collection.find({}).sort({ total: -1 })` worked on a real MongoDB and threw

```
TypeError: keyOrList is not iterable
```

on the SQLite fallback. A real `FindCursor.sort()` accepts a field plus a
direction, a list of `[field, direction]` pairs, an object, OR a `Map`, and
ADR-0025 makes the driver the shape this fallback imitates - so all of those now
work here too, via the exported `sortSpec()` helper.

  NOT affected: Node's chain was already lazy and chainable on both providers,
  because a real `FindCursor` is lazy and so is the fallback `Cursor`. That is
  the shape PHP and Ruby were brought to by ADR-0036.

  MEASURED 2026-08-04 against a real MongoDB 7.0.39: 4 chain cases x 2 providers
  x 4 frameworks = 32 combinations, of which **10 failed** before this change and
  0 fail after. Pinned by the substitutability suite in all four frameworks,
  which asserts every spelling on BOTH providers, that `skip` composes, that an
  ASCENDING sort actually ascends (a direction ignored outright would pass a
  descending-only test), and that the chain is LAZY - a document inserted after
  the chain is built but before it is iterated must appear.

### Breaking (`Tina4Request.session` is now `Tina4Session | null`)

**What changed.** `req.session` is typed `Tina4Session | null`. TypeScript will now flag
`req.session.get(...)`, `req.session.set(...)` and every other direct member access.

**Why.** The old type was simply false. The session backend can be unreachable, and the
contract in that case (ADR-0021) is to log the failure and DEGRADE - serve the request
without a session rather than return a 500. Until now the request path did not implement
that at all: `new Session()` and `sess.start()` were unguarded in the dispatch pipeline,
and `sessionAutoStart` sat outside the dispatch try, so an unusable
`TINA4_SESSION_BACKEND` did not degrade, did not 500, it KILLED THE WORKER PROCESS. With
the degrade implemented, `req.session` is genuinely null on that path.

So the compiler is not flagging new failures. It is flagging call sites that were ALWAYS
capable of failing at runtime and had no type-level warning that they were.

**Migration.** Use optional chaining, and decide what your route does without a session:

```ts
// before
const userId = req.session.get("user_id");

// after - read
const userId = req.session?.get("user_id");

// after - when the route genuinely cannot proceed without one
if (!req.session) return res.json({ error: "Session unavailable" }, 503);
req.session.set("user_id", user.id);
```

`TINA4_SESSION_STRICT=true` keeps the old "never serve without a session" behaviour: the
request path re-raises instead of degrading, so a route that reaches your handler always
has one. No framework code dereferences `req.session` (0 call sites), so nothing internal
changed.
### Breaking (DocStore: a missing MongoDB driver now raises)

`TINA4_MONGO_URI` set with the `mongodb` package NOT installed used to throw a bare `ERR_MODULE_NOT_FOUND` naming an npm package rather than the framework decision that led there. It now
raises `DocStoreDriverMissing`, naming the provider and what is missing (ADR-0033,
applying ADR-0024 rule 3).

Re-measured 2026-08-04 at `v3` HEAD in a REAL driverless environment - no mock, no
faked import - one env produced two shapes and four messages across the family:
Python, PHP and Ruby silently returned the local SQLite store, Node threw a bare
`ERR_MODULE_NOT_FOUND`. Silent degradation here means production writes landing in a
container-local file nobody reads, which vanishes on the next deploy, with no error at
any point.

**Migration - one of two lines:**

```
npm install mongodb          # use the real provider
unset TINA4_MONGO_URI        # or use the local SQLite store, explicitly
```

Also changed: `isServerless()` is now CONFIGURATION ONLY. It used to already reflect configuration only - Node was right here, and the other three moved to match it, which is
what routed the call into the local branch; without this an app branching on it would
take the local path and never reach the raise. The error message names the env var that
supplied the URI and never its VALUE, because a Mongo URI routinely carries
`user:password@` and an error string is the most-logged text a framework emits.

### Breaking: the DB query-cache key now carries database identity

CACHE CONTRACT invariant `the-cache-key-carries-database-identity` (ADR-0024).

`QueryCache.queryKey()` returned `query:<sql>:<params>` with nothing naming the
connection, so on ANY shared backend (redis / valkey / memcached / mongodb /
database) two databases cross-served each other's rows. Two apps pointed at one
Redis, or one app with a primary and an analytics connection, silently read each
other's data. Identical SQL text across tenants is the COMMON case, not an edge
case, so the collision was the normal outcome - a data-isolation failure wearing
a caching costume.

The key is now `query:<engine://host:port/database>\0<sql>\0<params>`.
Credentials are excluded on purpose: a password in the key means every rotation
cold-starts the cache, and a shared backend's key namespace is visible to every
tenant of it. Nothing per-process is included either - a pid or a salt would
isolate the databases by accident and destroy the point of a shared cache,
because no instance would ever hit another's entry.

`DatabaseAdapter` gains an optional `cacheIdentity` field, set by
`createAdapterFromUrl()` and the `initDatabase()` config path.
`QueryCache.queryKey(sql, params)` gains an optional third argument; existing
two-argument calls still compile and behave as before (empty identity).

**Migration:** every entry already in a persistent DB query cache
(`TINA4_DB_CACHE=true`) becomes a MISS on upgrade. The cache refills from the
database on first read; expect one cold-cache period per deploy, sized by
`TINA4_DB_CACHE_TTL`. A cold cache is safe, cross-served rows are not. Apps not
running `TINA4_DB_CACHE=true` are unaffected. No action is required.

### Fixed (queue operations acted on the local file store, not the configured backend)

Every operation must act on the CONFIGURED backend. These calls appeared to succeed
while operating on the wrong data, which is the worst failure class because nothing
surfaces it. `pop_by_id` was broken in ALL FOUR frameworks.

- `popBatch()` and `popById()` called `this.liteBackend` unconditionally, so they read
  the LOCAL FILE STORE and never saw a mongodb job. A consumer draining a
  mongodb-backed queue in batches got nothing, forever, with no error. `popBatch` now
  loops the atomic `pop()` on an external backend, and `popById` claims the document
  through a new mongodb operation.

### Fixed (a queue method could be a fatal error instead of resolving)

Every public `Queue` method must RESOLVE on every backend the framework offers. A
method that does not exist cannot even reach a refusal, so the upgrade path is
severed rather than degraded.

- No code change was needed. Node's rabbitmq/kafka throw-at-construction was listed
  in the contract fixture as a violation of this rule; it is not. ADR-0022 decision 8
  chose it deliberately over documenting an at-most-once data-loss footgun. The
  FIXTURE was corrected, and a regression test now pins that those backends refuse
  BY NAME rather than half-working.

### Fixed (queue priority was ignored on every backend but file)

- `push(..., priority)` is now honoured on the `mongodb` backend: priority is stored
  top-level and the dequeue sorts highest-first, ties oldest-first — the same policy
  the file backend already applied. An urgent job queued behind a backlog used to wait
  for all of it in production while prioritising correctly in development. Here the Mongo pop sort was RIGHT all along (`{ priority: -1, createdAt: 1 }`) but
  priority never ARRIVED: the `QueueBackend` interface declared
  `push(queue, payload, delay?)` with no priority parameter, and `Queue.push`
  passed priority only to `liteBackend`. The sort ordered on a field no document
  carried.
- Node already refuses the `rabbitmq` and `kafka` backends outright (ADR-0022), so
  there is no path on which a priority reaches a broker that cannot honour it.

### Fixed (a queue delay was silently dropped on every non-file backend)

- `push(..., delay)` is now honoured on the `mongodb` backend. It was silently DROPPED
  on every non-file backend in ALL FOUR frameworks, so a scheduled job fired immediately
  in production and on time in development. Here the Mongo backend DID write `delayUntil`, but the pop filter put five conditions
  in ONE `$or`, making the reservation gate and the delay gate alternatives rather
  than requirements. A fresh delayed job has no `availableAt`, matched
  `{ $exists: false }`, and was handed straight to a consumer. The two gates are
  now `$and`-ed.
- Node already refuses the `rabbitmq` and `kafka` backends outright (ADR-0022), so
  there is no path on which a delay reaches a broker that cannot honour it.

### Fixed (an unknown queue backend name silently used the file store)

- An unrecognised `TINA4_QUEUE_BACKEND` now RAISES, naming the bad value and the
  valid set, instead of falling through to the local file store. The name is also
  normalised (trimmed + lowercased), so ` RabbitMQ ` resolves.

  WHY: MEASURED 2026-08-03. A typo in `TINA4_QUEUE_BACKEND` produced a RUNNING app
  writing every job to local disk while the operator believed they were in
  RabbitMQ - jobs nothing consumes, on a container filesystem that vanishes on
  the next deploy, with no error at any point.

      python   raised, named the valid set     <- already correct
      ruby     raised, named the valid set     <- already correct
      php      SILENT FALLBACK to file
      nodejs   SILENT FALLBACK to file

  This is the same rule the SESSION backend already adopted, for the same
  reason, so two of four were simply behind.

  Pinned by `test/queueBackendValidation.test.ts`, with a negative case asserting the guard still accepts
  every documented name - without it, "make everything raise" would pass.
  Mutation-proved in both directions (guard disabled, normalisation removed).

### Fixed (array queries diverged from MongoDB, ADR-0025 clause 4)

- A query against an ARRAY field now behaves the way MongoDB behaves. The rule is
  one sentence: a condition on an array-valued field matches when ANY ELEMENT
  matches it (or the whole array equals the operand), and a negation matches when
  NO element does. Implemented over SQLite's `json_each`.

  WHY: MEASURED 2026-08-03 against a real MongoDB with an 18-case matrix. EIGHT
  behaviours diverged IDENTICALLY in all four frameworks, which is the signature
  of a contract nobody had written down:

      tags = "x" against ["x","y"]      mongo 1, fallback 0   (containment)
      tags $in ["x"]                    mongo 1, fallback 0
      nums = 1 against [1,2,3]          mongo 1, fallback 0
      nums $lt 2 against [1,2,3]        mongo 1, fallback 0
      tags $regex "^x$"                 mongo 1, fallback 0
      tags $nin ["x"]                   mongo 0, fallback 1   <- FALSE POSITIVE
      tags $ne "x"                      mongo 0, fallback 1   <- FALSE POSITIVE
      nums $gt 9 against [1,2,3]        mongo 0, fallback 1   <- FALSE POSITIVE

  The three false positives are the worst of it: the fallback returned documents
  Mongo EXCLUDES. `nums $gt 9` matched [1,2,3] because json_extract of an array
  returns its JSON TEXT and SQLite sorts any text above any number - a wrong
  answer, not a missing feature.

  Also fixed in the same pass: an object field is no longer matched by one of its
  values, and IS matched by the whole object.

  Pinned by `test/docstoreSubstitutability.test.ts`, which runs a 20-case matrix against BOTH providers and
  asserts they return the SAME counts - not a hard-coded number, so the test
  cannot drift towards whatever the fallback happens to do. Mutation-proved by
  removing the array branch from equality.

### Fixed (DocStore leaked a Mongo client per call, ADR-0025)

- `getCollection()` cached the connected client instead of building a new one on every
  call. Added `closeDocStore()` to close every Mongo client and the SQLite store.

  WHY: MEASURED 2026-08-03 against a real MongoDB - 20 calls left 40 server
  connections open, growing LINEARLY and without bound. It was invisible in
  development, because the SQLite fallback opens no connections at all: a
  resource leak that existed ONLY after the swap to the real provider, and that
  exhausts the server rather than erroring.

  The cache is keyed per (uri, database) so a reconfigure gets its own client, and it is
  guarded against the check-then-act race in which two concurrent first-callers
  both build a client and one is orphaned - the same leak, just rarer.

  Pinned by `test/docstoreSubstitutability.test.ts`, which drives three identical rounds plus 100 further
  calls and asserts the growth PLATEAUS. That is the distinction that matters: a
  pool legitimately opens several connections and then flattens; a leak keeps
  climbing. Mutation-proved by restoring one-client-per-call.

  NOT affected: PHP. Its ext-mongodb driver pools at the libmongoc level, so
  many Client objects sharing a URI share one pool - measured 0 growth over 60
  calls. It gets the same named test anyway, because correct-for-a-reason-we-did-
  not-choose is exactly what regresses silently.

### Breaking (DocStore is async on both providers, ADR-0025 clause 3)

- The DocStore fallback is now ASYNC, matching the MongoDB driver. `getCollection`
  and every collection method return a Promise; `find()` stays synchronous and
  returns a cursor whose `toArray()` is async - exactly the driver's shape.

      const orders = await getCollection("orders");
      const res    = await orders.insertOne({ total: 9.99 });
      const doc    = await orders.findOne({ _id: res.insertedId });
      for await (const d of orders.find({ total: { $gt: 5 } })) { /* ... */ }

  Also removed, because a real `FindCursor` does not have them:
    - `Cursor[Symbol.iterator]` - use `for await`, not `for ... of`
    - `Cursor.toList()`         - use `toArray()`

  WHY: this was the worst of the four frameworks' DocStore defects, because it
  changed the TYPE rather than the value. `getCollection()` and `insertOne()`
  returned a VALUE on the SQLite fallback and a PROMISE on the real driver, so
  identical source changed shape the moment `TINA4_MONGO_URI` was set - and a
  Promise is ALWAYS TRUTHY, so `if (doc)` succeeded for a document that did not
  exist. A developer got a real document locally and a thenable in production,
  with no error at any point. Measured 2026-08-03 against a real MongoDB.

  ADR-0025: the fallback imitates the driver. A driver cannot become sync, so
  the fallback becomes async. `node:sqlite` is still synchronous underneath -
  the work did not change, only the shape a call site sees, which is the half
  that was broken.

  Pinned by `test/docstoreSubstitutability.test.ts`, which asserts on BOTH
  providers that the entry points are thenable, that the cursor is
  async-iterable, and - the negative case - that it is NOT sync-iterable.

### Fixed (the substitutability harness only ran on one machine)

- `test/docstoreSubstitutability.test.ts` imported the ORM through a hardcoded
  absolute developer path, so it passed locally and died with
  `ERR_MODULE_NOT_FOUND` everywhere else. It was the ONLY failing file in the
  lab suite and had been failing since the harness landed. The path is now
  resolved from `import.meta.url`.

## 3.13.82 to 3.13.95

### Breaking: the rate limiter keys on the socket peer, not X-Forwarded-For

`X-Forwarded-For` is written by whoever sends it. Reading it unconditionally let
any client pick its own rate-limit bucket, and - worse - pick SOMEONE ELSE'S,
exhausting a third party's quota. Measured with `TINA4_RATE_LIMIT=3`: a rotating
`X-Forwarded-For` scored 200,200,200,200,200,200 where a fixed one correctly
scored 200,200,200,429,429,429.

`X-Forwarded-For` and `X-Real-IP` are now read ONLY when the raw socket peer is
listed in the new `TINA4_TRUSTED_PROXIES`. Within the chain the RIGHTMOST hop
that is not itself a trusted proxy wins, matching Rack and Express (a client can
prepend its own hop, so the leftmost entry is attacker-controlled even behind a
real proxy).

**Migration.** If your app runs behind a proxy, load balancer or ingress, set
`TINA4_TRUSTED_PROXIES` to that proxy's address or range. It accepts a
comma-separated mix of exact addresses and CIDR ranges, IPv4 and IPv6:

```
TINA4_TRUSTED_PROXIES=10.0.0.0/8
TINA4_TRUSTED_PROXIES=192.168.1.5, ::1, fd00::/8
```

It is EMPTY by default, which means trust nothing. If you leave it unset behind a
proxy, every client is bucketed under the proxy's address and you will
over-limit. That is deliberate: over-limiting is a degraded service, while the
previous behaviour was an open door. Direct-to-internet apps need no change.

See ADR-0019.
### Breaking: the response cache obeys RFC 9111 (Authorization and Vary)

The response cache keyed entries on method plus URL, with NO request header in
the key. It is a shared, server-side store, so on a secured GET route the first
caller's body was served to every later caller of the same URL. Measured
end-to-end on a real secured route: a valid token for `bob` returned alice's
private body with `X-Cache: HIT`. In Node, where route middleware runs before
the auth gate, an ANONYMOUS request returned 200 with alice's body.

Two RFC 9111 rules now apply, as they do in Varnish, nginx and Rails:

- Section 3 / 3.5: a response to a request carrying `Authorization` is NOT
  stored unless the response carries `Cache-Control: public`, `s-maxage` or
  `must-revalidate`.
- Section 4.1: `Vary` is honoured. The nominated request headers are recorded
  with the entry and must match on lookup; an absent field matches only an
  absent field. `Vary: *` is never stored.

**Migration.** Authenticated GETs are no longer cached by default. If a
response body is genuinely identical for every caller, opt back in per
response:

```typescript
res.header("Cache-Control", "public");
```

Only add it where the body carries nothing user-specific. Public GET caching is
unchanged. See ADR-0020 and `plan/v3/features/043-caching.md`.

### Breaking: an unknown TINA4_CACHE_BACKEND raises instead of falling back to memory

An unrecognised name silently became an in-process memory cache, so a typo
(`TINA4_CACHE_BACKEND=redsi`) produced a running app that shared nothing while the
operator believed it was Redis. It now raises, naming the bad value and the valid
set - the contract `TINA4_SESSION_BACKEND` already uses.

**Migration.** Fix the spelling. Valid: `memory`, `file`, `redis`, `valkey`,
`memcached`, `mongodb`, `database` (plus the aliases `memcache`, `mongo`, `db`).

### CORS denies by default, and never pairs the wildcard with credentials

**Breaking:** `TINA4_CORS_ORIGINS` defaulted to `*`, which allowed every origin
on a fresh install. It now defaults to UNSET, which denies every cross-origin
request: no `Access-Control-Allow-Origin` is sent, and the browser's own CORS
check blocks the request. Django, Rails and ASP.NET all require an explicit
policy before emitting any CORS header, and now so does Tina4.

**Migration:** name the origins your frontend runs on.

```
TINA4_CORS_ORIGINS=https://app.example.com
```

Comma-separate several. `TINA4_CORS_ORIGINS=*` restores the old allow-any
behaviour for anyone who wants it: only the DEFAULT changed, not the capability.
Non-browser clients (curl, server-to-server) never consult CORS and are
unaffected. The status code of a denied preflight is unchanged at 204.

Also in this change:

- `Access-Control-Allow-Origin: *` is never sent alongside
  `Access-Control-Allow-Credentials: true`. The Fetch Standard's CORS check
  treats `*` as a literal once the request carries credentials, so every browser
  rejects the pair. When both are configured the wildcard wins, credentials are
  dropped, and a warning names the fix.
- `Vary: Origin` is now sent whenever the allowed origin is computed from the
  request's `Origin` header, including when the origin is REJECTED. Without it a
  shared cache can store one origin's response and serve it to another
  (RFC 9110 s12.5.5). It is not sent for a constant `*`, which does not vary.
- Every rejected cross-origin request logs an actionable warning naming the
  origin, the environment variable, and the fix. Silence was the common thread
  in every defect this audit found.

See ADR-0018.

### Fixed: the default CORS pipeline now honours `TINA4_CORS_CREDENTIALS`

`startServer` wires `middleware.use(cors())`, and that function form never read
`TINA4_CORS_CREDENTIALS`. Only the opt-in `CorsMiddleware` class did. A
documented environment variable did nothing in the default pipeline.

The cause was two implementations of one feature. `cors()` and `CorsMiddleware`
now share a single `CorsPolicy`, and a conformance test asserts the two produce
identical headers. `resetCorsWarnings()` is exported as a test seam.

### CORS preflight responses now carry `Allow`

A CORS preflight (`OPTIONS` with an `Origin`) returned 204 with the
`Access-Control-*` headers but no `Allow`, while a bare `OPTIONS` to the same
path returned `Allow`. A preflight IS an OPTIONS response, so it now carries
`Allow` too, derived from the router's real method set (RFC 9110 s9.3.7).

This is conformance, not a deviation - see ADR-0013. The frameworks' own
OPTIONS handlers already emit `Allow` (Django's `View.options()`, Express's
router). The add-on CORS libraries omit it only because they short-circuit
ahead of the framework and skip its OPTIONS handler. Tina4 owns both paths in
one dispatcher.

`Allow` and `Access-Control-Allow-Methods` are NOT interchangeable: `Allow` is
what the RESOURCE supports, `Access-Control-Allow-Methods` is what the CORS
POLICY permits cross-origin (`TINA4_CORS_METHODS`, a static list as in every
mainstream library). A policy naming DELETE on a GET-only route is still a 405.

Non-breaking: one added response header on a 204; no existing header changes.


### Breaking: route middleware now runs after the auth gate

Dispatch order is now identical in all four frameworks:

```
pre-match globals -> match -> post-match globals -> auth gate -> route middleware -> handler
```

Node previously ran the route's OWN middleware BEFORE the gate, so middleware
attached to a secured route processed requests that were about to be rejected -
a body parser or audit hook saw unauthenticated traffic. The other three run it
after, as does the mainstream convention (Laravel orders
`->middleware(['auth', ...])` this way; Django puts `@login_required`
outermost). See ADR-0012.

Global middleware is unaffected: it already ran before the gate and still does,
so a global rate limiter or access log continues to see 401s.

**Migration:** middleware passed per-route now only runs for requests that pass
auth. If yours must see rejected requests (rate limiting, access logging),
register it globally with `MiddlewareRunner.use()` instead - and add
`static preMatch = true` if it must also run when no route matched.


### Fixed: a middleware CLASS attached per-route now RUNS

`.middleware(SomeMiddlewareClass)` was inert in Node. `runRouteMiddlewares`
invoked every spec as `mw(req, res, next)`, which for a class throws
`TypeError: Class constructor SomeMiddlewareClass cannot be invoked without
'new'` - so the route answered 500, and `MiddlewareSpec` (`Middleware | string`)
did not admit a class in the first place. Python and PHP have always run
per-route class hooks.

A class attached per-route now runs its `beforeX` hooks through the SAME
`MiddlewareRunner.runBefore` as global middleware - same discovery, same
return-value table, no second runner - and its `afterX` hooks with the global
after pass once the handler is done. Function middleware `(req, res, next)` and
string specs (`"ResponseCache:300"`) behave exactly as before.

**Migration, and the risk here is Node-specific:** a middleware class attached
to a route currently does nothing, so any that were attached speculatively (or
left behind after a refactor) will START EXECUTING. Grep for `.middleware(` and
check every argument that is a class - its `beforeX` hooks can now deny a
request and its `afterX` hooks now run. The equivalent call is broken rather
than silent in the other frameworks (Ruby raises `NoMethodError`), so there the
same change is broken-to-working, not inert-to-live.

Related: the after pass now also runs when a route's middleware
short-circuits. It used to return early, so a response-cache HIT skipped every
global `afterX` hook, and a route middleware that short-circuited WITHOUT ending
the response left the request hanging with no `end()` at all.


### Breaking: what a middleware hook RETURNS decides the pipeline

One table, for every `beforeX`/`afterX` hook, at every scope (global and
per-route):

| the hook returns    | what happens                                                              |
|---------------------|---------------------------------------------------------------------------|
| a Response object   | SHORT-CIRCUIT. That object IS the response, at ANY status.                |
| the `[req, res]` pair | rebind both, continue                                                   |
| `false`             | SHORT-CIRCUIT. Send the response as set; if still default and unwritten, 403. |
| `undefined` / `null`  | continue                                                                |

Node previously honoured only the `[req, res]` pair and IGNORED both a returned
Response object and a returned `false` - a hook that did
`return response.redirect("/login")` had its redirect overwritten by the handler
that then ran anyway.

The Response rule is the PRIMARY mechanism because it is the only one that can
express a 3xx. The old "status >= 400 short-circuits" behaviour is RETAINED as a
legacy compatibility path, so middleware written before this contract keeps
working - but it cannot express a redirect, which is exactly why it is no longer
the main mechanism.

**Migration:** a hook that returned `false` or a Response object was previously
ignored and the handler ran anyway; now it stops the pipeline. That is the
intent of both returns, but if any hook returns a response object
*incidentally* - e.g. `return res.header("X-Trace", id)`, which returns the
response for chaining - it now short-circuits the request. Return `[req, res]`
(or nothing) from a hook that means "continue".


### Fixed: hook discovery dropped every INHERITED hook

`MiddlewareRunner` discovered hooks with `Object.getOwnPropertyNames(cls)`,
which returns a class's OWN statics only. For `class Sub extends Base` with
`static beforeBase` on the base, discovery returned `["beforeSub"]` and the
inherited hook simply never ran - silently, with no error, even though
`Sub.beforeBase` is a live function. A shared base middleware class (the normal
way to share an auth or audit hook) was therefore dead code in Node. Python
returns `['before_base', 'before_sub']` and Ruby `[:before_base, :before_sub]`;
Node was the only one of the four that lost hooks.

Discovery now walks the prototype chain and runs BASE-class hooks first, then
each derived class's own, de-duping an override to its first (base) position -
the same semantics as Python's `_discover_methods` (`reversed(__mro__)` over
`__dict__`) and Ruby's `discover_methods` (`ancestors.reverse_each`).
Within a class, source-declaration order is unchanged.


### Changed

- **Breaking: `Messenger.inbox()` takes the folder FIRST.** The signature is now
  `inbox(folder = "INBOX", limit = 20, offset = 0)`, matching the Python master
  (`inbox(folder="INBOX", limit=20, offset=0)`), PHP (`inbox($folder, $limit, $offset)`)
  and Ruby (`inbox(folder:, limit:, offset:)`). Node was the sole outlier at
  `inbox(limit, offset, folder)`, and because it is positional-only, the same
  positional call meant something different in Node than in every other language.

  Migration -- move the folder to the front:

  ```ts
  // before
  const archived = await messenger.inbox(20, 0, "Archive");
  // after
  const archived = await messenger.inbox("Archive", 20, 0);
  ```

  `inbox()` with no arguments is unchanged, which is the common call. A
  TypeScript caller passing the old form gets a compile error (`TS2345:
  Argument of type 'number' is not assignable to parameter of type 'string'`),
  so the break surfaces at build time rather than as a silently-wrong folder at
  runtime. Plain-JavaScript callers get no such warning -- grep for `.inbox(`
  before upgrading.

- **Breaking: `Messenger.read()` returns `null` for a UID that does not exist.**
  It previously returned a fully-shaped-but-blank `ImapFullMessage` (the uid
  echoed back, every other field `""`), under a comment claiming "parity with
  Python's `{}`". That object is TRUTHY, whereas Python's `{}`, PHP's `null` and
  Ruby's `nil` are all falsy -- so Node was the one framework where
  `if (!message)` could not distinguish "no such message" from a real one, and a
  caller had to inspect individual fields to find out. A missing UID is still
  NOT an error and still does not throw; the return type is now
  `Promise<ImapFullMessage | null>`.

  Migration -- null-check the result:

  ```ts
  // before
  const message = await messenger.read(uid);
  if (!message.subject) { /* might be missing, might be a blank subject */ }
  // after
  const message = await messenger.read(uid);
  if (!message) { /* definitively no such UID */ }
  ```

  TypeScript flags every unchecked property access on the result
  (`TS18047: 'message' is possibly 'null'`), so the break is caught at build
  time. The now-unreachable `emptyFullMessage()` helper is deleted.

- **Breaking: `QueryBuilder.get()` returns a `DatabaseResult`, not a bare array.** All
  three other frameworks return the `DatabaseResult` that `db.fetch()` produces (Python
  `orm/query_builder/__init__.py`, PHP `QueryBuilder::get()`, Ruby `QueryBuilder#get`).
  Node returned a plain array, so the same builder chain produced a different type per
  language and portable code could not read `.records`, `.count`, `.limit` or `.offset`.

  Migration -- read `.records` for the rows:

  ```ts
  // before
  const rows = await User.query().where("age > ?", [28]).get();
  rows.length;
  // after
  const result = await User.query().where("age > ?", [28]).get();
  result.records.length;
  ```

  `DatabaseResult` is iterable, so `for (const row of result)` and `[...result]` keep
  working unchanged, and `response()` / `res.json()` already auto-serialize it to a JSON
  array -- a route returning `.get()` directly needs no change at all. Only code that
  called an Array method (`.length`, `.map`, `.filter`) on the result must move to
  `.records`. The no-default-LIMIT behaviour from v3.13.39 is unchanged.

- **Breaking: `Model.all()` no longer takes a `where`/`params` filter.** The signature
  is now `all(limit = 100, offset = 0, include?, orderBy?)`, matching the Python master,
  PHP and Ruby. Node was the sole outlier of the four: its extra leading `where`/`params`
  shifted every following argument, so the same positional call meant different things
  in different languages.

  Migration -- a filtered read moves to `where()`, which already exists and takes the
  conditions first:

  ```ts
  // before
  const adults = await User.all("age > ?", [28]);
  // after
  const adults = await User.where("age > ?", [28]);
  ```

  `all()` with no arguments is unchanged, which is the overwhelmingly common call. A
  TypeScript caller passing the old form gets a compile error (`TS2345: Argument of type
  'string' is not assignable to parameter of type 'number'`), so the break surfaces at
  build time rather than as malformed SQL at runtime. Plain-JavaScript callers get no
  such warning -- grep for `.all("` before upgrading.

- **Breaking: the metrics payload is now the native engine's shape.** `fullAnalysis` no
  longer returns a `violations` key. The ranked `offenders` list replaces it and
  `--fail-on` reads that same list, so one concept has one name instead of two.
  Verified before removal: zero consumers outside the tests.

- **Breaking: `fileDetail` returns the engine's per-file shape.** It no longer returns
  `total_lines`, `classes`, `imports` or `warnings`, and `functions` is now a COUNT rather
  than a list. Anything reading those keys must move to the engine's fields, or call
  `fullAnalysis` and read `most_complex_functions` for per-function detail.

- **Breaking: the empty-class warning is gone and is not coming back.** The old
  hand-rolled analyzer flagged `class Foo {}` with no members. An empty class is usually
  CORRECT rather than a defect: marker classes, base exception types, DTO placeholders.
  Tina4 itself ships `MetricsEngineError` as exactly that, so the check flagged the
  framework's own correct code. A check that fires on correct code is noise, and noise is
  why the offenders list went unread for months. The engine's vocabulary stays the four
  things that are actionable: complexity, large file, low maintainability, untested.

- **Breaking: the column-metadata primary-key flag is `primaryKey`.** Node and PHP use `primaryKey`; Python and Ruby use `primary_key`. Each follows its own
  language's paradigm because this is framework API surface, not data. The COLUMN NAME
  itself is unaffected and still mirrors the database verbatim.

- **Breaking: metrics REQUIRE the `tina4` CLI on PATH, with no fallback.** All four
  frameworks deleted their own hand-rolled analyzer, so `fullAnalysis`, `offenders` and
  `fileDetail` now shell out to `tina4 metrics --json` (ADR-0002: one engine, so a number
  measured in one language is comparable with the same number measured in another). A
  missing or stale CLI raises and names the install command instead of quietly returning
  worse numbers; the dev-admin endpoints answer 503, or 404 for an unknown file path.
  Previously a failure fell back to the local analyzer, which is exactly how four
  frameworks came to disagree about the same file. The file census behind the dashboard
  (`quick_metrics`) stays in-process and needs no CLI: it is a glob-and-count, and the
  engine is 8x to 37x slower on that path.

- **Breaking: every ORM read path that takes a `limit` now defaults to 100 rows, and
  four of them had no cap at all.** `db.fetch()`, `all()`, `select()` and `withTrashed()`
  took an optional `limit` with NO default, and the adapters only append a `LIMIT` clause
  when one is given, so each returned every row. `where()`, `cached()` and a
  `scope()`-generated method defaulted to 20. All seven now default to 100
  (`DEFAULT_ROW_CAP`, exported from `@tina4/orm` so the ORM and the DB layer cannot drift
  apart on the number).

  Migration: this one can change results in both directions. A caller relying (knowingly
  or not) on an unbounded read must now ask for it: `Model.where(sql, [], 10000)`. A
  caller relying on the old 20 gets 100. Code that already passes a limit is unaffected.
  `all()` and `select()` gained `limit`/`offset` parameters, appended after the existing
  ones, so positional callers keep working.

  `QueryBuilder.get()` and `db.fetchAll()` are deliberately UNCHANGED and stay uncapped.
  Neither takes a `limit`, so a cap there can only ever be silent, and that silent
  `LIMIT 100` was the data-loss-on-read footgun removed in 3.13.39. `fetchAll` needed a
  structural change to keep that promise: Node's adapters read `limit: 0` as `LIMIT 0`
  (zero rows) rather than as the "no truncation" sentinel Python and PHP use, so the cap
  could not live on `fetch`'s parameter default without `fetchAll()` silently inheriting
  it. Both now share one internal body; `fetch` applies the cap, `fetchAll` passes the
  limit through untouched.

- Internal: the SQL dialect-translation module is renamed
  `packages/orm/src/sqlTranslation.ts` -> `packages/orm/src/sqlTranslator.ts`, so the filename
  matches the `SQLTranslator` class it exports (and the sibling frameworks). Consumers import the
  class by name from the package barrel (`export { SQLTranslator, QueryCache }`), and no exports
  map ever pointed at the file path, so this is a filename alignment with no API change.

### Fixed

- **`tina4 deploy docker` produced images that could not start.** Of the eight
  Dockerfile generators in the stack (four templates in the `tina4` CLI plus one
  in each framework's own CLI), exactly one was correct. Python named
  `python -m tina4_python.cli`, a package with no `__main__.py`, so the container
  died on startup; PHP ran `php index.php <addr>`, but `App::run(?host, port)`
  never reads argv so the address was dropped and production never engaged;
  Node named a path that exists only inside the tina4-nodejs monorepo and
  depended on tsx, which `npm ci --omit=dev` strips. Every generator now names a
  published entry point and requests production. Verified by scaffolding,
  generating, building and running a container for all four languages.
- **`serve` no longer kills PID 1.** The port-reclaim step read `lsof -ti`
  without validating it. Where lsof prints a different shape, a non-numeric field
  coerced to 0 or 1 -- and signalling PID 0 hits every process in the caller's
  own process group. In a container the server IS PID 1, so it killed itself
  (Node logged "Killed existing process on port 7148 (PID: 1 ...)" then exited
  143; PHP logged the same attempt and survived by luck). Reclaiming is now
  skipped inside a container, only all-digit PIDs are accepted, and PID 0, PID 1
  and the current process are never signalled.
- **The npm package ships built JavaScript.** `bin` pointed at a shell script
  running `npx tsx src/bin.ts`, and the package published TypeScript sources
  only -- so a production container had to fetch tsx from the network at start.
  `bin` is now `packages/cli/dist/bin.js`, a self-contained bundle importing only
  Node built-ins; `prepublishOnly` guarantees dist/ is in the tarball and
  `prepare` builds it in a fresh checkout. Verified with `--network none`.
