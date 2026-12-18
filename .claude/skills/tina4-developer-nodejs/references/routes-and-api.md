# Routes & API Development (Node.js)

## File-Based Routes

Routes in `tina4-nodejs` are **file-based** — there is no `get('/hello', handler)` registration in a
route file. A route file's **method is its filename** and its **URL path is its directory**:

```
src/routes/hello/get.ts            →  GET  /hello
src/routes/users/get.ts            →  GET  /users
src/routes/users/post.ts           →  POST /users
src/routes/users/[id]/get.ts       →  GET  /users/{id}
src/routes/users/[id]/put.ts       →  PUT  /users/{id}
src/routes/users/[id]/delete.ts    →  DELETE /users/{id}
```

- Valid method filenames: `get`, `post`, `put`, `delete`, `patch` (`.ts` or `.js`).
- A dynamic segment is a directory named `[id]` — it becomes the URL param `{id}`. A catch-all is
  `[...slug]` → `{...slug}`.
- Each file **`export default`s the handler**: `(request, response) => …`.

```typescript
// src/routes/hello/get.ts   →  GET /hello
import type { Tina4Request, Tina4Response } from "tina4-nodejs";

export default async function (request: Tina4Request, response: Tina4Response) {
  return response.text("Hello World");
}
```

```typescript
// src/routes/users/[id]/get.ts   →  GET /users/{id}
import type { Tina4Request, Tina4Response } from "tina4-nodejs";
import { HTTP_OK, HTTP_NOT_FOUND } from "tina4-nodejs";
import { User } from "../../../models/User.js";

export default async function (request: Tina4Request, response: Tina4Response) {
  const user = await User.findById(request.params.id);
  if (!user) return response({ error: "Not found" }, HTTP_NOT_FOUND);
  return response(user, HTTP_OK);        // object → JSON automatically
}
```

```typescript
// src/routes/users/post.ts   →  POST /users  (secure by default — Bearer required)
import type { Tina4Request, Tina4Response } from "tina4-nodejs";
import { HTTP_CREATED, HTTP_BAD_REQUEST } from "tina4-nodejs";
import { User } from "../../models/User.js";

export const meta = { summary: "Create a user", tags: ["Users"] };   // optional Swagger metadata

export default async function (request: Tina4Request, response: Tina4Response) {
  const { name, email } = request.body as { name?: string; email?: string };
  if (!name || !email) return response({ error: "name and email are required" }, HTTP_BAD_REQUEST);

  const user = await User.create({ name, email });      // false on validation/driver failure
  if (!user) return response({ error: "Could not create user" }, HTTP_BAD_REQUEST);
  return response(user, HTTP_CREATED);
}
```

### Imperative routes (for public writes, protected GETs, WebSockets)

A file-based route sets its auth with exported booleans: `export const noAuth = true;` (public
write), `export const secure = true;` (protected GET), `export const noCsrf = true;` (webhook). Or
register the route imperatively in `app.ts` and chain a modifier. `get`/`post`/`put`/`patch`/`del`/`websocket` are exported from `tina4-nodejs`:

```typescript
import { post, get, websocket } from "tina4-nodejs";

post("/api/login", loginHandler).noAuth();   // public write (opts out of the Bearer guard)
get("/api/me", meHandler).secure();          // protect an otherwise-public GET
websocket("/ws/chat", chatHandler).secure(); // require a JWT on the WS upgrade
```

`RouteRef` chainable modifiers: `.secure()`, `.noAuth()`, `.cache()`, `.middleware(...)`.

## Smart Response Types

The `response` object is **callable** and also has explicit methods:

- `response(data, status?)` — object → JSON, string → text, with an optional status code
- `response.json(data, status?)` — force JSON
- `response.text(str, status?)` / `response.html(str, status?)` / `response.xml(str, status?)`
- `await response.render("template.twig", data, status?)` — Frond template (**async — `await` it**)
- `response.redirect("/path", code?)`
- `response.file("path/to/file", { download?, contentType? })`
- `response.status(code)`, `response.header(name, value)`, `response.cookie(name, value, opts?)`,
  `response.clearCookie(name)`, `response.error(code, message, status?)`
- `await response.stream(asyncIterable, contentType?)`

Status-code constants are exported from `tina4-nodejs`: `HTTP_OK` (200), `HTTP_CREATED` (201),
`HTTP_NO_CONTENT` (204), `HTTP_BAD_REQUEST` (400), `HTTP_UNAUTHORIZED` (401), `HTTP_NOT_FOUND` (404),
`HTTP_UNPROCESSABLE` (422), `HTTP_SERVER_ERROR` (500), etc.

## Path & Query Parameters

`request.params` holds **route params only** (typed ones arrive coerced, e.g. `{id:int}` → number) —
never the query string or body. Query-string values are on `request.query` (always strings):

```typescript
// GET /search?q=hello&page=2   →  src/routes/search/get.ts
export default async function (request: Tina4Request, response: Tina4Response) {
  const query = request.query.q ?? "";
  const page = parseInt(request.query.page ?? "1", 10);
  // …
}
```

There is no `request.getParam()`. The parsed body is on `request.body` (JSON is auto-parsed); headers
are on `request.headers`.

## Middleware

A middleware is `(req, res, next) => void | Promise<void>`. Attach per-route via `.middleware(...)`
on an imperative route, or register built-ins by string spec (e.g. `"ResponseCache:300"`).

```typescript
import { get } from "tina4-nodejs";
import type { Tina4Request, Tina4Response } from "tina4-nodejs";

async function requireAdmin(req: Tina4Request, res: Tina4Response, next: () => void) {
  if ((req.user as any)?.role !== "admin") return res.json({ error: "Forbidden" }, 403);
  next();
}

get("/api/admin/stats", statsHandler).secure().middleware(requireAdmin);
```

The framework installs CORS and request logging globally; rate limiting is built in and turned
on with `TINA4_RATE_LIMIT` (below). Built-in
middleware classes exported from `tina4-nodejs` include `CorsMiddleware`, `RateLimiterMiddleware`,
`SecurityHeadersMiddleware`, `CsrfMiddleware`, `RequestLogger`.

A middleware CLASS has static `beforeX` / `afterX` hooks (`Router.use(Cls)` globally, or pass the
class to `.middleware(...)`). What each hook returns decides what happens next (ADR-0045):

- `beforeX`: return the response to answer and stop (any status, so a redirect works too), `false`
  to refuse with a 403, or nothing to continue. `[req, res]` also continues; it does not swap
  objects. A response left at 400 or more, or one already written, stops the chain. Anything else
  is a logged 500.
- `afterX`: change the response in place and return nothing (or return the response). The
  `[req, res]` pair also keeps it, with a logged warning (it was a 500 in 3.13.171 only). `false` or
  anything else is a logged 500. Every `afterX` runs, whatever an earlier
  one returned.

A hook is a `static` method whose name starts with `before` or `after`. A middleware class with none would never
run, so the app refuses to start and names the class and its route (`MiddlewareConfigError`,
ADR-0123, 3.13.172).

```typescript
import { Router } from "tina4-nodejs";
import type { Tina4Request, Tina4Response } from "tina4-nodejs";

class Stamp {
  static beforeStamp(req: Tina4Request, res: Tina4Response) {
    if (!req.headers["x-api-key"]) return res.json({ error: "Unauthorized" }, 401);  // answers, stops
    return undefined;                                                                // continues
  }
  static afterStamp(req: Tina4Request, res: Tina4Response) {
    res.header("X-Served-By", "tina4");                                              // keep the response
  }
}

Router.use(Stamp);
```

## Swagger / OpenAPI

Auto-generated at `/swagger`. Add per-route metadata by exporting `meta` from the route file:

```typescript
export const meta = {
  summary: "List all active users",
  tags: ["Users"],
  responses: { "200": { description: "A list of users" } },
  security: "public",            // "public" | "bearerAuth" — documents the auth requirement in the spec
};
```

> Note: `meta.security` only affects the **Swagger document**. Actual auth enforcement is driven by
> the HTTP method (writes secure-by-default), the imperative `.secure()` / `.noAuth()` modifiers and
> the file-route `export const secure` / `noAuth` flags — not by `meta.security`.

## CSRF / Form Token Protection

State-changing Frond forms include a CSRF token via `{{ formToken() }}`:

```twig
<form method="post" action="/contact">
    {{ formToken() }}
    <input type="text" name="name">
    <button type="submit">Send</button>
</form>
```

The framework validates a `formToken` in the body on write requests (enable CSRF with
`TINA4_CSRF=true`). A form token proves ORIGIN (this write came from a form you rendered), not
identity. CSRF and `.noAuth()` are orthogonal:

- **Public form** (contact, sign-up): a `.noAuth()` route + `{{ formToken() }}` in the form. It posts
  with no login AND stays CSRF-protected. `.noAuth()` no longer skips CSRF.
- **Protected form**: a real identity token authenticates the write (sent as `Authorization: Bearer`).
  A form token is not an identity, so a protected route 401s without one - send the login token, do
  not drop `.noAuth()`.
- **Webhook / server-to-server** (no browser, no form): `.noCsrf()` (or `export const noCsrf = true`
  in a route file), with `.noAuth()`, opts out of the form-token check.

Never skip CSRF protection on server-rendered forms.

## CORS, Rate Limiting

Both are built in. CORS is installed globally; rate limiting is off until `TINA4_RATE_LIMIT` turns
it on. Override via `.env` or by configuring the middleware.
CORS is **deny by default** (ADR-0018), in development too: with `TINA4_CORS_ORIGINS` unset no
`Access-Control-Allow-Origin` is sent and the browser blocks cross-origin calls. List the origins you
allow, e.g. `TINA4_CORS_ORIGINS=http://localhost:5173,https://app.example.com` (`*` allows any, and is
then never paired with credentials). Same-origin requests need nothing.

Rate limiting is built in and off by default (ADR-0049). `TINA4_RATE_LIMIT=true` turns it on at
240 requests per 60 seconds per client address; a number sets the limit (`TINA4_RATE_LIMIT=100`),
and `TINA4_RATE_WINDOW` sets the window in seconds (default 60, decimals allowed). The policy is
read once, at startup.

- **Breaking in 3.13.171:** Node was the one port that limited every app by default (100 per 60
  seconds). It no longer does. To keep the old behaviour set `TINA4_RATE_LIMIT=100` in `.env`, or
  `TINA4_RATE_LIMIT=true` for the new default of 240 per 60 seconds.
- It is a token bucket: the limit is the burst, and tokens come back at limit/window a second. A
  refused request takes no token.
- `TINA4_RATE_LIMIT=false` (or `0`, `no`, `off`, or unset) leaves it off; `false`/`off` also stand
  down any `RateLimiterMiddleware` you attached, and say so once in the log.
- A value that cannot work stops `startServer()` with a `RateLimitConfigError` naming the setting:
  the limit, the window, `TINA4_RATE_LIMIT_URL` and `TINA4_TRUSTED_PROXIES` are all checked.
- One process counts in memory (`TINA4_RATE_LIMIT_URL=memory://`, the default). Several workers
  share one quota through Redis or Valkey:
  `TINA4_RATE_LIMIT_URL=redis://:password@redis:6379/0?prefix=my-app`. Limiting on with
  `memory://` and more than one worker (the production cluster `TINA4_PRODUCTION=true` starts, or
  `WEB_CONCURRENCY` above 1) stops startup, because each worker would count on its own. If Redis
  stops answering, requests are let through, one error is logged a minute, and
  `isRateLimitDegraded()` (exported from `tina4-nodejs`) reports it until Redis is back.
- Every request counts before route matching and before the auth gate, so a 404 and a failed
  sign-in count too. To slow down sign-in guessing, rely on this global limiter: a
  `RateLimiterMiddleware` attached to one route uses the same buckets and never counts a request
  twice.
- Health and readiness probes (`TINA4_HEALTH_PATH` or `/__health`, `/health`, `/__ready`, `/ready`,
  exact paths only) and a CORS preflight are never counted.
- The client address comes from the same resolver as `req.ip`, which honours `X-Forwarded-For` only
  from proxies listed in `TINA4_TRUSTED_PROXIES` (exact addresses or CIDR ranges, as a comma list or
  a JSON array). A malformed forwarded chain is ignored and the proxy's own address is used. Behind a
  proxy or load balancer, list it there, or every client shares one limit.
- Every allowed response carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and
  `X-RateLimit-Reset` (the Unix time the bucket is full again). A refusal is a 429 with
  `Retry-After`, `Cache-Control: no-store` and the body
  `{"error":"Too Many Requests","status":429,"retry_after":17}`.
- `rateLimiter({ limit, windowSeconds })` (or `new RateLimiter({ limit, windowSeconds })`) attached
  to a route gives that route its own limit, on top of the global one.
