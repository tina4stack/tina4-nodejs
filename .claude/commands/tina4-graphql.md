# Set Up Tina4 GraphQL Endpoint

Create a GraphQL API endpoint with schema, resolvers, and the built-in route.

## Instructions

1. Define your schema with types, queries, and mutations (or generate it from a model)
2. Give each query and mutation its resolver
3. Serve it with `gql.registerRoute()`; do not hand-write a POST route for it

## Schema, Resolvers and Route (`src/app/graphql.ts`)

Import it once in `app.ts` to register: `import "./src/app/graphql.js";`

```typescript
import { GraphQL } from "tina4-nodejs";
import User from "../models/User.js";

const gql = new GraphQL();

// Define a type
gql.addType("User", {
    id: { type: "ID!" },
    name: { type: "String!" },
    email: { type: "String!" },
    role: { type: "String" },
});

// Queries: name, arguments, return type, resolver (root, args, context)
gql.addQuery("user", { id: "ID!" }, "User", async (_root, args) => {
    const user = await User.findById(args.id);
    return user ? user.toDict() : null;
});

gql.addQuery("users", { limit: "Int", offset: "Int" }, "[User]", async (_root, args) => {
    const rows = await User.all(Number(args.limit ?? 20), Number(args.offset ?? 0));
    return rows.map((user) => user.toDict());
});

// Mutations
gql.addMutation("createUser", { name: "String!", email: "String!" }, "User", async (_root, args) => {
    const user = await User.create({ name: args.name, email: args.email });
    return user.toDict();
});

// Serve it: public POST /graphql (TINA4_GRAPHQL_ENDPOINT or the argument changes the path)
gql.registerRoute();

export { gql };
```

## Auto-Generate Schema from ORM

```typescript
import { GraphQL } from "tina4-nodejs";
import Product from "../models/Product.js";

const gql = new GraphQL().fromOrm(Product);  // type, product(id), products(limit, offset), create/update/delete
gql.registerRoute("/api/graphql");
```

## What the built-in route does

- **Public:** no bearer token needed. A resolver that needs a user reads `context.request`.
  `gql.registerRoute().secure()` requires a token instead.
- **JSON only:** the media type must be `application/json` (any case, parameters allowed); anything
  else gets 415 with `{"data": null, "errors": [{"message": "GraphQL requires a Content-Type of application/json"}]}`.
- **CSRF still applies:** with `TINA4_CSRF=true` a browser POST needs a form token or a bearer token.
- **Envelope:** `{"query", "variables"}` in, `{data, errors}` out.
- POST only: there is no GET handler and no GraphiQL page.

## GraphQL Query Syntax Reference

```graphql
# Simple query
{ users { id name email } }

# Named query with variables
query GetUser($id: ID!) {
    user(id: $id) { id name email role }
}

# Mutation
mutation CreateUser($name: String!, $email: String!) {
    createUser(name: $name, email: $email) { id name }
}

# Aliases
{ first: users(limit: 1) { name } page: users(limit: 10, offset: 10) { name } }

# Fragments
fragment UserFields on User { id name email }
query { user(id: 1) { ...UserFields } }

# Directives
query ($showEmail: Boolean!) {
    user(id: 1) { name email @include(if: $showEmail) }
}
```

## Key Rules

- Put the schema in `src/app/`, not in routes
- Resolvers receive `(root, args, context)`; `context.request` is the HTTP request
- `await gql.execute(query, variables, context)` runs a query in code without HTTP
- For protected GraphQL, chain `.secure()` on `registerRoute()`
