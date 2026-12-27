# Krikbuzz Live Walkthrough

## (a) How a reconnecting fan gets missed balls with no gaps or duplicates

The server uses a persist-then-broadcast pipeline backed by a 1,000-ball in-memory ring buffer and Postgres fallback:

- In [src/server/app.ts](src/server/app.ts), `emitNextBall` writes each delivery to Postgres (`UNIQUE(match_id, seq)`) first, records it in the ring buffer via `hub.recordBall(ball)`, reduces it into `matchState`, and only then calls `hub.broadcast` with a single JSON serialization.
- In [src/server/realtime.ts](src/server/realtime.ts), when a client connects to `/ws?matchId=demo&since=<seq>`, `handleConnection` immediately registers the socket in `mode: 'buffering'`. Any live deliveries that arrive mid-replay are queued into `client.buffer` instead of being sent out of order.
- The hub replays all balls with `seq > since` in ascending order from `BallRingBuffer` (or falls back to `loadBallsSince` in Postgres if `since` is older than the oldest buffered sequence).
- Once replay finishes, `handleConnection` flushes `client.buffer`, skipping any frame whose `seq <= client.lastSentSeq`, then flips `client.mode` to `'live'`.
- On the client ([src/client/src/ws.ts](src/client/src/ws.ts)), `LiveMatchSocket` reconnects with exponential backoff and jitter, sends `since=lastSeq`, deduplicates by `seenSeqs`, and triggers a REST backfill (`GET /api/matches/demo/balls?since=...`) if a sequence gap is ever detected.

## (b) How the AI is stopped from inventing stats

No code path trusts an LLM to write a match statistic:

- **Commentary** ([src/server/commentary.ts](src/server/commentary.ts)): `CommentaryCache.warmBatch` asks the LLM for up to 25 deliveries per call ahead of the simulator (never blocking a ball). Every returned string passes through `validateCommentaryLine`, which extracts all numbers with a regex and checks that every number and every match player name exists in that delivery's ground-truth data. Any mismatch, timeout (2.5 s in [src/server/llm.ts](src/server/llm.ts)), or invalid JSON falls back to `buildTemplateCommentary`, tagged `template`.
- **Ask the Match** ([src/server/ask.ts](src/server/ask.ts)): Step 1 runs `routeIntentByRules` against a fixed whitelist of 13 intents (`top_scorer`, `batter_score`, `best_bowler`, `score`, `run_rate`, `required_rate`, `partnership`, `last_wicket`, `last_over`, `extras`, `boundaries`, `fours`, `sixes`). Opinions, forecasts, empty data, and prompt-injection patterns return `I can't answer that from this match's data.`. Step 2 calls `routeIntentWithLlm` only when unmatched, restricting output to JSON `{intent, params}` from the same whitelist. Step 3 (`answerFromState`) computes every number from the stored cycle balls via the pure reducer in [src/shared/reducer.ts](src/shared/reducer.ts) and fills a deterministic template.
- **Innings summary** ([src/server/summary.ts](src/server/summary.ts)): `computeInningsHighlightFacts` computes the 3 facts in code; optional LLM phrasing is rejected by `validateSummaryHighlights` if any number is absent from the input facts.

## (c) What breaks first at 100,000 concurrent fans and how to fix it

1. **Single-process WebSocket fan-out CPU and memory**: Holding 100,000 open TLS/WS connections in one Node 22 process exhausts file descriptors, heap memory, and event-loop time during `broadcast` loops. **Fix**: run stateless WS gateway nodes horizontally behind a load balancer with Redis pub/sub (already scaffolded in [src/server/redis.ts](src/server/redis.ts)) so each node holds a smaller shard (for example 5,000 to 10,000 sockets).
2. **Socket OS and backpressure limits**: Slow mobile clients cause `bufferedAmount` to spike and exhaust RAM. **Fix**: tune kernel limits (`ulimit -n`), keep the existing 1 MB `MAX_BUFFERED_AMOUNT` drop threshold and 25 s heartbeat in [src/server/realtime.ts](src/server/realtime.ts), and offload TLS termination to the edge proxy.
3. **Reconnect storms hitting Postgres**: If a node restarts, tens of thousands of clients reconnecting at once with `?since=<seq>` can saturate DB connections. **Fix**: serve recent replays purely from each node's in-memory `BallRingBuffer`, apply jittered exponential backoff on the client ([src/client/src/ws.ts](src/client/src/ws.ts)), and put `/api/matches/:id/state` and `/balls` behind short-TTL CDN snapshots (for example 1 to 2 s cache headers).
4. **Chat and prediction write bursts**: Synchronous per-message Postgres inserts and broadcast amplification at high fan volume overload the primary DB. **Fix**: batch chat inserts in short micro-batches (100 to 250 ms), enforce sliding-window rate limits in Redis before hitting Postgres, and partition/archive high-volume chat history.
