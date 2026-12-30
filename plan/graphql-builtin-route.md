# Task: Built-in GraphQL HTTP route (Node)

**Outcome:** `gql.registerRoute(path?)` serves the engine the way tina4-php's `register()`
and tina4-ruby's `register_route` do: a public POST that takes only the `application/json`
media type (415 otherwise) and stays behind the CSRF check. The docs and skills stop
teaching a hand-written `.noAuth()` POST route.

## Scope
- [x] Read PHP `register()` and Ruby `register_route` (v3, plus the in-flight strict-media-type branches)
- [x] `registerRoute()` + `isJsonMediaType()` in `packages/core/src/graphql.ts`
- [x] `RouteRef.secure()` overrides an earlier `.noAuth()` (last wins, as in Python), found while testing `registerRoute().secure()`
- [x] Real-server tests, mutation-proved
- [x] Docs: CLAUDE.md, README, `.claude/commands/tina4-graphql.md` (taught an API Node does not have),
      developer skill (3 trees), GraphiQL claim in the AI context files, CHANGELOG
- [ ] CI green with zero skips

## Parity
| Behaviour | Python | PHP | Ruby | Node |
|-----------|--------|-----|------|------|
| Built-in POST route | ✅ (this release) | ✅ | ✅ | ✅ |
| Media type exactly application/json | ✅ | in flight | in flight | ✅ |
| Public (no bearer) | ✅ | ✅ | in flight | ✅ |
| Behind CSRF when TINA4_CSRF=true | ✅ | ✅ | ✅ | ✅ |
| Last of noAuth/secure wins | ✅ | not checked | not checked | ✅ |

## Tests (written first, real - no mocks, positive + negative)
- [x] test/graphqlBuiltinRoute.test.ts: the same matrix as tests/test_graphql_builtin_route.py in tina4-python,
      plus `.noAuth().secure()` 401 and `.secure().noAuth()` 200 on plain routes.
- [x] test/mcpRouteListAuth.test.ts: public-write floor 14 -> 13, `/post-noauth-secure` asserted secured.

## Bugs
- [x] `.noAuth().secure()` stayed public: the `.secure()` was ignored.
- [x] The body parser keeps the JSON text only for a lower-case media type; the route reads the raw string otherwise.

## Commits
- (see PR)

## Status: In Progress
