# Authentication & Services (Node.js)

## OpenID Connect SSO

Configure SSO in `.env`. The issuer drives discovery; do not build provider-specific adapters.

```ini
TINA4_SSO_ISSUER=https://identity.example.com/realms/my-app
TINA4_SSO_CLIENT_ID=my-app
TINA4_SSO_CLIENT_SECRET=replace-me
TINA4_SSO_REDIRECT_URI=https://app.example.com/auth/callback
TINA4_SSO_SCOPES=["openid", "profile", "email"]
TINA4_SSO_VERIFY=introspection
```

When configured, Tina4 mounts `GET /auth/login`, `GET /auth/callback`, and
`POST /auth/logout`. A route collision stops startup. A provider that cannot be reached at start-up only logs a warning: the
application serves, ordinary routes never contact the provider, and the SSO routes answer 503
`SSO_PROVIDER_UNAVAILABLE` until discovery succeeds (retried at most once a minute). Existing secured routes receive the
normalized identity through `request.user`; provider tokens stay inside reserved Session data.

```typescript
import { Sso } from "tina4-nodejs";

const sso = await Sso.fromIssuer();
const identity = sso.identity(request.session);
```

Use a provider recipe only to find its standards-based issuer and client settings. The runtime API
stays provider-neutral. `TINA4_SSO_VERIFY=introspection` (default) asks the provider's introspection endpoint and needs a
client secret. `TINA4_SSO_VERIFY=jwks` verifies the ID token against the provider's published keys
(RS256/ES256, strict sub/iss/aud/exp/nonce, `TINA4_SSO_CLOCK_SKEW` default 60, at most 300, keys cached for
`TINA4_SSO_JWKS_MAX_AGE` seconds, default 3600, at most 86400; a larger or non-digit value fails configuration) and needs no secret;
use it for providers without introspection, such as Microsoft Entra ID (claim map `{"roles":"roles"}`).
It uses Node's built-in `crypto`.

## JWT Authentication

`Auth` and the standalone functions come from **core** (`tina4-nodejs`), not the ORM subpackage:

```typescript
import { Auth, getToken, validToken, hashPassword, checkPassword } from "tina4-nodejs";
```

`Auth.*` are static aliases of the same functions (`Auth.getToken`, `Auth.validToken`,
`Auth.hashPassword`, `Auth.checkPassword`, `Auth.authenticateRequest`, `Auth.getPayload`), so either
form works.

### Setup

Set a secret in `.env`:
```env
TINA4_SECRET=a-long-random-string-here     # e.g. `openssl rand -hex 32`
```

In local dev (`TINA4_DEBUG=true`) a per-machine secret is generated automatically into `.env.local`.
In CI / production you MUST set `TINA4_SECRET` yourself.

### Minting a token (login)

A login route is a **public write**. Open it with `.noAuth()` on an imperative registration in
`app.ts` (below), or — file-based — with `export const noAuth = true;` in its `post.ts`:

```typescript
// app.ts
import { startServer, post, Auth, getToken } from "tina4-nodejs";
import { User } from "./src/models/User.js";

post("/api/login", async (request, response) => {
  const { email, password } = request.body as { email: string; password: string };
  const user = (await User.where("email = ?", [email]))[0];   // single row → where(...)[0]
  if (!user || !Auth.checkPassword(password, user.password as string)) {
    return response({ error: "Invalid credentials" }, 401);
  }
  const token = getToken({ userId: user.id, email: user.email });   // expiresIn is MINUTES (default: TINA4_TOKEN_EXPIRES_IN, else 60)
  return response({ token });
}).noAuth();

startServer();
```

### Verifying a request

File-based write routes are already gated (401 without a valid Bearer). Inside a handler, recover the
verified payload with `Auth.authenticateRequest(request.headers)`:

```typescript
// src/routes/me/get.ts  — protect a GET by registering it .secure() in app.ts, OR verify here:
import type { Tina4Request, Tina4Response } from "tina4-nodejs";
import { Auth } from "tina4-nodejs";
import { User } from "../../models/User.js";

export default async function (request: Tina4Request, response: Tina4Response) {
  const auth = Auth.authenticateRequest(request.headers);     // verified payload, or null
  if (!auth) return response({ error: "Unauthorized" }, 401);
  const user = await User.findById(auth.userId as number);
  return response(user);
}
```

`validToken(token)` returns the decoded payload (truthy) or `null`. `getPayload(token)` only decodes the
claims — it does NOT check the signature or expiry, so never use it to authorise a request.

A guard of your own lets a request in only when `isIdentityPayload(validToken(token))` is true. The
token `form_token()` puts in a page is valid too, and any visitor can read it.

### Password hashing

```typescript
const hash = Auth.hashPassword("mypassword");         // store this
const ok   = Auth.checkPassword("mypassword", hash);  // true
```

## Auth footguns

tina4-nodejs is **secure by default**: `POST`/`PUT`/`PATCH`/`DELETE` require a valid Bearer token;
`GET`/`HEAD`/`OPTIONS` are public. The write default and 401 are enforced in source
(`packages/core/src/router.ts:206-208` computes `secureDefault` for write methods; `authGate.ts:81`
writes the `401 {"error":"Unauthorized"}` when no valid token resolves). Get these wrong and you
either ship an unauthenticated write or fight phantom 401s.

### An unexpected 401 means "authenticate the request", not "open the route"

**`.noAuth()` is a LAST RESORT.** When a write route returns 401 in dev or from a client, the fix is
almost always to **send the Bearer token** the route legitimately requires
(`Authorization: Bearer <token>`) — not to strip its auth. Reserve `.noAuth()` for endpoints that
are *genuinely* public: login, register, health-check, inbound webhooks.

* **Never blanket `.noAuth()` to silence 401s.** Slapping it on every write that returns 401 doesn't
  "fix auth" — it **ships unauthenticated writes**. A 401 on `POST /orders` means the request
  arrived without a valid token; authenticate it, don't open the route.

### Auth flags on a file-based route are module exports

A route file opts in or out with exported booleans that route discovery reads (`routeDiscovery.ts`;
only a real `true`/`false` counts):

```typescript
// src/routes/api/login/post.ts — a public write
export const noAuth = true;            // opens the write (same as .noAuth()); CSRF still applies
export default async function (request, response) { /* ... */ }

// src/routes/api/reports/get.ts — protect a GET (public by default)
export const secure = true;

// src/routes/api/webhooks/stripe/post.ts — server-to-server webhook
export const noAuth = true;
export const noCsrf = true;            // opts out of the form-token check (validate the signature!)
```

The imperative form in `app.ts` is equivalent:

```typescript
// app.ts
post("/api/login", loginHandler).noAuth();      // login has no token yet — public by necessity
post("/api/webhooks/stripe", stripeHandler).noAuth();

// A GET opts INTO auth the same way (chained on the imperative registration):
get("/api/reports", reportsHandler).secure();   // .secure(), not .secured()
```

`.secure()` / `.noAuth()` live on the imperative `RouteRef` (`router.ts:97-106`). `.secured()` does
not exist for HTTP routes — it's a WebSocket-upgrade concept only.

### `meta.security` DOCUMENTS auth in Swagger — it does NOT enforce it

A route's `meta.security` is consumed **only** by the Swagger/OpenAPI generator
(`packages/swagger/src/generator.ts:306`) — never by `authGate.ts` or request dispatch. So it is
**documentation, not enforcement** (the Node analogue of Python's swagger `@security()` trap):

* `meta: { security: "bearerAuth" }` on a public-by-default **GET** documents that it needs a token
  but leaves the route **open** — the worst kind of drift (Swagger claims it's secured; it isn't).
* `meta: { security: "public" }` on a **write** documents it as public while it still **401s**.

The real gate is always the method default plus `.secure()` / `.noAuth()`. Use `meta.security` to
make the docs *match* the enforcement, never as a substitute for it. `addSecurityScheme()` (from
`tina4-nodejs/swagger`) likewise only registers an OpenAPI scheme — it changes no enforcement.

## Sessions

Configure the backend in `.env`:
```env
TINA4_SESSION_BACKEND=file    # file, redis, valkey, mongodb, database
```

`request.session` is available in handlers:

```typescript
request.session.regenerate();                    // at sign-in, before storing the identity
request.session.set("userId", user.id);
const userId = request.session.get("userId");   // undefined if unset
request.session.delete("userId");
request.session.destroy();                       // logout
```

## Queue System

Background jobs (emails, uploads, imports). `Queue` comes from `tina4-nodejs`:

```typescript
import { Queue } from "tina4-nodejs";
import type { QueueJob } from "tina4-nodejs";
```

### Producing

```typescript
const queue = new Queue({ topic: "order-emails" });
queue.produce("order-emails", { orderId: order.id, email: buyerEmail }, /* priority */ 0, /* delaySeconds */ 0);
```

`produce(topic, payload, priority = 0, delay = 0)` — higher `priority` runs first; `delay` (seconds)
defers processing.

### Consuming (a background worker)

`consume()` is an **async generator** — iterate it with `for await` and call `.complete()` on each
job:

```typescript
const queue = new Queue({ topic: "order-emails" });
for await (const job of queue.consume("order-emails")) {
  const j = job as QueueJob;
  await sendOrderEmail(j.data);
  j.complete();          // or j.fail() / j.retry()
}
```

`new Queue({ topic, backend })` also supports external backends (`"rabbitmq"`, `"kafka"`, `"mongo"`);
the default is the zero-config file-backed queue.

## Email (Messenger)

```typescript
import { Messenger } from "tina4-nodejs";

// src/routes/contact/post.ts
export default async function (request: Tina4Request, response: Tina4Response) {
  const { email } = request.body as { email: string };
  await new Messenger().send(
    email,                                   // to (string or string[])
    "Thanks for reaching out",               // subject
    "<h1>We received your message</h1>",     // body
    true,                                    // html = true
  );
  return response({ status: "sent" });
}
```

`send(to, subject, body, html?, text?, cc?, bcc?, replyTo?, attachments?, headers?)` returns
`{ success, error }`. In dev, the framework's dev mailbox captures mail (view it under `/__dev/`).

## WebSocket

WebSocket routes are registered imperatively. The handler is
`(connection, event, data)` where `event` is `"open" | "message" | "close"`:

```typescript
// app.ts
import { websocket } from "tina4-nodejs";

websocket("/ws/chat", async (connection, event, data) => {
  if (event === "message") {
    await connection.broadcast(data);        // send to all connected clients
  }
});                                          // add .secure() to require a JWT on the upgrade
```

## Events

Decouple app logic with `Events` (static, from `tina4-nodejs`):

```typescript
import { Events } from "tina4-nodejs";

Events.on("user.created", async (data: any) => {
  await new Messenger().send(data.email, "Welcome!", "<p>…</p>", true);
});

// Fire it after creating a user:
Events.emit("user.created", { id: user.id, email: user.email });
```

`Events.once(event, cb)` runs a listener once; `Events.off(event, cb?)` removes listeners. A throwing
listener is logged and does not abort the rest of `emit`.

## GraphQL

`GraphQL` (from `tina4-nodejs`) builds a schema from your models with `fromOrm(Model)` (chainable;
adds `user(id)`, `users(limit, offset)` and create/update/delete mutations) plus custom resolvers
registered with `GraphQL.resolve("Query" | "Mutation" | "<Type>", "field", fn)`. Serve it with the
built-in route, `gql.registerRoute()`. Do not hand-write a POST route for it: the built-in route
already takes care of the request checks below.

```typescript
// src/app/graphql.ts - import it once in app.ts to register: import "./src/app/graphql.js";
import { GraphQL } from "tina4-nodejs";
import { User } from "../models/User.js";

const gql = new GraphQL().fromOrm(User);
gql.registerRoute();            // POST /graphql
```

- **Path:** the argument, else `TINA4_GRAPHQL_ENDPOINT`, else `/graphql`. `registerRoute("api/graphql")`
  serves `/api/graphql` (a missing leading `/` is added).
- **Public:** no bearer token is needed. A resolver that needs a user reads it from
  `context.request` (the request is in the context). To require a token on every call, chain it:
  `gql.registerRoute().secure()`.
- **JSON only:** the request's media type must be `application/json` (any case, parameters such as
  `; charset=utf-8` allowed). Anything else gets 415 and
  `{"data": null, "errors": [{"message": "GraphQL requires a Content-Type of application/json"}]}`.
- **CSRF still applies:** with `TINA4_CSRF=true` a browser POST needs a form token (`X-Form-Token`)
  or a bearer token, like any other write route.
- **Body and reply:** `{"query": "...", "variables": {...}}` in, the `execute()` envelope
  `{data, errors}` out. Malformed JSON gets an `Invalid JSON in request body` error.
- POST only: there is no GET handler and no GraphiQL page.

To run a query in code without HTTP, `await gql.execute(query, variables, context)` returns the
same envelope.

## i18n / Localization

Translation JSON files go in `src/locales/` (`en.json`, `fr.json`, …; `TINA4_LOCALE_DIR` overrides
the folder). Set `TINA4_LOCALE=en` in `.env`. In Frond templates use the `t()` function global —
there is no `trans` filter:

```twig
{{ t("welcome", {"name": user.name}) }}
{{ t("logout") }}
```

`startServer()` auto-wires `t` when the locale folder holds `.json` files. If a page you render with
`res.render()` reports `t` as undefined, register it yourself at boot:
`Frond.addGlobal("t", (key, params) => i18n.t(key, params))` with an `I18n` instance.

`I18n` (from `tina4-nodejs`) exposes the same translations to code.

## Caching

Built-in, zero-dependency caching. Use `{% cache %}` blocks in Frond templates, or the cache API in
code (`cacheGet` / `cacheSet` / `responseCache` middleware, all from `tina4-nodejs`) for expensive
operations. Models also have `Model.cached(sql, params, ttl)` for TTL-cached raw queries.
