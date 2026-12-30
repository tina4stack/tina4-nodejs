# Task: drive the WebSocket tests over real sockets

**Outcome:** no test double left in the Node WebSocket suites. Every test that
touches a connection runs a real `WebSocketServer` on 127.0.0.1 with real
clients doing a real upgrade.

## Scope
- [x] `test/websocket.test.ts`: drop `MockSocket` + `injectClient` (fake sockets
      written into the server's private client map); registry and rooms cases
      now use real servers and real clients
- [x] `test/websocketHardening.test.ts`: header note about the old FakeBackplane
      is history (the file already relays through a real Redis); its real-socket
      helpers moved to `test/_wsClients.ts` so both suites share them
- [x] Sweep the other WS suites (fragments, frame limit, max connections, peer
      close, dev reload, wsAuth): no doubles found

## Parity
| Item | Python | PHP | Ruby | Node |
|------|--------|-----|------|------|
| WS tests double-free | separate task | separate task | separate task | ✅ |

## Tests (real, positive + negative)
- [x] registry reflects a connected client, empties when it closes
- [x] room membership, delivery, non-member exclusion, exclude list, empty room
- [x] NEW: a closed connection leaves every room; the member that stays still gets traffic
- [x] mutation proof: exclude list ignored, removeClientFromAllRooms no-op,
      room broadcast to every client - each goes red, green once restored

## Bugs
- none found

## Commits
- tests: drive websocket tests over real sockets (branch tests/websocket-real-sockets)

## Status: Complete
