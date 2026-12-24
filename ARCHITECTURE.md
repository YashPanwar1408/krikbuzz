# Krikbuzz Live — Architecture

## 1. System Diagram

```mermaid
flowchart LR
  Client["Mobile / Desktop PWA (public/index.html + sw.js)"]
  API["HTTP API + Static Server (src/server.js)"]
  WSHub["WebSocket Hub (/ws)"]
  Sim["Ball Simulator Loop (src/match.js)"]
  DB[("SQLite WAL (src/db.js)")]
  Redis[("Optional Redis Pub/Sub (src/redis.js)")]
  Groq["Groq LLM API (src/ai.js)"]

  Client -->|"REST + Bearer HMAC"| API
  Client <-->|"WS Replay + Live Events"| WSHub
  API --> DB
  Sim -->|"Atomic Ball + Over Scoring"| DB
  Sim -->|"Publish Event"| Redis
  API -->|"Publish Chat"| Redis
  Redis -->|"Fan-out to Instances"| WSHub
  Sim -.->|"Async Non-Blocking"| Groq
  API -->|"Moderation / Intent Only"| Groq
```

## 2. Data Model (`src/db.js`)

SQLite runs in `WAL` mode (`PRAGMA busy_timeout=5000`) with five tables:

| Table | Columns | Purpose |
| --- | --- | --- |
| `users` | `id (PK)`, `email (UNIQUE)`, `name`, `hash`, `role` | Fan & admin accounts (`scryptSync` + per-user random salt) |
| `balls` | `seq (PK)`, `innings`, `over`, `data (JSON)`, `commentary` | Immutable delivery log indexed on `(innings, over)` |
| `preds` | `user`, `innings`, `over`, `bucket`, `points`, `created_at`, `PK(user, innings, over)` | Enforces 1 prediction per fan per over; stores scored points (`10`, `3`, `0`) |
| `chat` | `id (PK)`, `user`, `name`, `text`, `at` | Persistent fan chat history (last 30 replayed on WS connect) |
| `summaries` | `innings (PK)`, `data (JSON)`, `created_at` | Cached 3-highlight AI innings summaries (G2) |

## 3. Ball & Scorecard Flow

1. **Tick (`src/server.js` → `tick()`):** Every `BALL_MS` (`<= 3000ms`), or on admin `POST /api/matches/demo/simulate`, `M.bowlWithMeta()` computes `nextBall(last())`.
2. **Atomic Persistence (`src/match.js`):** Inside a single SQLite `BEGIN ... COMMIT` transaction:
   - Inserts the ball with monotonic `seq` into `balls`.
   - If the over finished (`legal && legalBalls % 6 === 0`) or innings ended (`wickets >= 10 || legalBalls >= 120`), computes the over's actual run bucket (`0-5`, `6-10`, `11+`) and scores all `NULL` rows in `preds` for `(innings, over)`.
3. **Immediate Fan-Out (<1s):** Immediately publishes:
   - `{ type: "ball", seq, ... }`
   - `{ type: "scorecard", seq, scorecard }` (computed from **all** balls of the current innings so `batters.runs + extras === runs` and `bowlers.legalBalls === legalBalls`, with run outs excluded from bowler wicket counts and striker/non-striker derived from one canonical source)
   - `{ type: "over_scored", ... , leaderboard }` when an over completes.
4. **Non-Blocking AI Enrichment:** `AI.commentary(b)` runs asynchronously after broadcast. Its output is validated by `validCommentary()` before persisting to `balls.commentary` and publishing `{ type: "commentary", seq, text }`. On innings end, `AI.inningsSummary()` runs asynchronously and publishes `{ type: "innings_summary", summary }`.

## 4. Reconnect Replay (Gapless & Ordered)

```mermaid
sequenceDiagram
  participant C as Client
  participant WS as WS Hub
  participant DB as SQLite

  Note over C: Network drops at seq 42 while balls 43-46 arrive
  C->>WS: Connect /ws with matchId=demo and since=42
  WS->>DB: Query balls WHERE seq > 42 ORDER BY seq
  DB-->>WS: Return balls 43, 44, 45, 46
  WS-->>C: Replay balls 43-46, chat, and scorecard
  WS->>WS: Register client in live set in same turn
  WS-->>C: Stream live ball 47 and onward
```

Because `M.since(sinceSeq)`, `ws.send(...)`, and `clients.add(ws)` execute in a single synchronous JavaScript turn with no `await` between replay and subscription, no `tick()` can interleave between replayed and live balls. The client also maintains a `seenBallSeqs` set and monotonic `seq` guard to drop duplicates.

## 5. AI Guardrails

- **Live Commentary (`AI.commentary` + `validCommentary`):**
  - Never blocks ball delivery; falls back to `template(b)` if the API key is missing, times out (`2.5s`), contains any digit (`/\d/`), exceeds `159` chars, or contradicts the exact ball outcome (runs `0/1/2/3/4/6`, `wide`, or `wicketKind` such as `bowled` vs `caught` vs `lbw` vs `run out`).
- **Ask the Match (`AI.ask`):**
  - The LLM **never generates numbers**. Deterministic regex + player lookup handles common queries directly; otherwise, Groq is prompted to return **only** an intent label from a strict allowlist (`score`, `run_rate`, `top_scorer`, `top_wicket_taker`, `fours`, `sixes`, `extras`, `last_over`, `current_batters`, `current_bowler`, `overs_remaining`, `wickets_list`, `target`, or `none`).
  - Every number and name in the response is computed directly in JS from stored SQLite ball rows. Questions about future outcomes, external players, or unavailable metrics return a fixed refusal.
- **Chat Moderation (`AI.abusive`):**
  - Combines an instant regex blocklist (English + Hinglish profanity) with a prompt-injection-hardened Groq check wrapping user input in `<message>` tags and accepting only `BLOCK` or `OK`, returning HTTP `422` on abuse.

## 6. Trade-offs & 100k-Fan Bottleneck Analysis

- **SQLite (`node:sqlite`) vs. Postgres:** Zero-setup single-file persistence with fast WAL reads for one match, ideal for local/single-host deployment. Trade-off: single-writer lock limits horizontal write scaling across nodes.
- **In-app Simulator vs. Worker:** Running `setInterval(tick)` inside `server.js` keeps deployment to one process (`SIMULATOR=false` disables it on secondary instances). At scale, the simulator should be a dedicated leader-elected worker.
- **What breaks first at 100,000 fans:**
  1. Single Node process memory, file-descriptor limits, and `JSON.stringify` fan-out CPU / network egress.
  2. Reconnect storms querying `balls` from SQLite simultaneously when thousands of mobile clients drop and reconnect after a tunnel/cell handoff.
  - **Mitigation:** Put multiple stateless WS edge nodes behind a load balancer backed by Redis Pub/Sub (`src/redis.js`), isolate the simulator worker, migrate storage to Postgres + read replicas, cap WS replay to recent balls paired with a cached scorecard snapshot, and apply jittered exponential reconnect backoff (already implemented client-side).
