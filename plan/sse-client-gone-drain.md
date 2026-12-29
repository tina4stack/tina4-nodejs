# Task: An SSE stream lets go of a client that has left

**Outcome:** a client leaving a `res.stream()` response ends the stream at once
whatever the pump was waiting on, the source is closed, and the leave is
logged at DEBUG `SSE/stream client disconnected` (tina4-python parity).

## Scope
- [x] Reproduce on a real server with a real client: ticking, flood (never awaits), idle (waits on its own promise)
- [x] `pumpStream`: race `next()` and `drain` against the response closing; release the source; log the leave at DEBUG
- [x] `test/sse.test.ts`: flood, idle, reset cases + the level read from the real JSON log file
- [x] Mutation-prove the new cases
- [x] CHANGELOG entry

## Parity
| After a real hang-up | Python | PHP | Ruby | Node |
|----------------------|--------|-----|------|------|
| ticking source stops, cleanup runs | fixed (py PR) | yes | yes | yes (already) |
| flood source stops, cleanup runs | fixed (py PR) | yes | yes | fixed here |
| idle source closed | fixed: cancelled at its await | at its next write (sync model) | not closed: thread blocked in user code | closed when its own await settles (language limit) |
| leave logged | DEBUG | not logged | DEBUG (rb PR) | DEBUG (here) |

## Tests (real server, raw socket, no doubles)
- [x] flood: the generator is closed, stream() resolves, no pull after, server still serves
- [x] idle: stream() resolves while the generator still waits; it is closed once its wait ends
- [x] reset (RST via resetAndDestroy): closed, resolved, no pull after, server still serves
- [x] every disconnect line is DEBUG; no hang-up or reset reaches ERROR; a raising source is still ERROR

## Bugs
- [x] a flood source after a hang-up: the pump awaited a `drain` that never fires on a closed socket, so the stream, source and heartbeat hung forever
- [x] an idle source after a hang-up: the pump waited on its `next()` until the source produced again, then wrote into a dead socket

## Commits
- 6930913e  streaming: let go of an SSE client that has left (tina4-nodejs#320)
- 6715b59e  streaming: split pumpStream so no function is a metrics offender
- c27c36b1  streaming: keep responseStreaming.ts within the metrics function budget

## Status: Complete
