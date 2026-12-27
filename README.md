# Krikbuzz Live

**Live URL:** https://krikbuzz-live-15gk.onrender.com

Real-time T20 ball-by-ball cricket broadcast platform built as a single deployable Node 22 service: Fastify REST API, WebSocket fan-out with gap-free replay, pure-reducer scoreboard, deterministic T20 simulator, over-run predictions, moderated fan chat, grounded Ask the Match, background-cached AI commentary, Web Push wicket alerts, and installable PWA.

## Screenshots

### Live Broadcast, AI Highlights, and Ball-by-Ball Commentary
![Live broadcast view with sticky scoreboard, AI innings highlights, over timeline, and commentary feed](docs/screenshots/01-live-broadcast.jpg)

### Over Run Prediction
![Over run prediction tab with lock countdown and 0-5, 6-10, 11+ buckets](docs/screenshots/02-predictions.jpg)

### Live Leaderboard
![Live leaderboard ranked by prediction points](docs/screenshots/03-leaderboard.jpg)

### Moderated Fan Chat
![Fan chat tab with boundary highlight banner and real-time messages](docs/screenshots/04-fan-chat.jpg)

### Ask the Match (Grounded Stats and Voice Input)
![Ask the Match tab returning run rate computed directly from stored balls](docs/screenshots/05-ask-the-match.jpg)

## Architecture

```mermaid
flowchart LR
  Client[React PWA Client] -->|REST /api/*| App[Node 22 Fastify + ws]
  Client <-->|WS /ws?matchId=demo&since=seq| App
  App --> Sim[Deterministic T20 Simulator]
  Sim --> Reducer[Pure Ball Reducer]
  App --> DB[(Postgres)]
  App <-->|Optional REDIS_URL| Redis[(Redis Pub/Sub + Leader Lock)]
  App --> LLM[llm.ts: Gemini then Groq]
  LLM -.->|2.5s timeout fallback| Cache[(Commentary Cache)]
```

## Quick Start (Local)

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables:
   ```bash
   cp .env.example .env.local
   ```
   Set `DATABASE_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD`. LLM keys (`GEMINI_API_KEY`, `GROQ_API_KEY`) are optional.
3. Run migrations and seed `demo` match + admin user:
   ```bash
   npm run migrate
   ```
4. Build and start:
   ```bash
   npm run build
   npm start
   ```
   Open `http://localhost:3000`.

### Two-Instance Compose (Redis Pub/Sub + Nginx)

```bash
docker compose up --build
```
Starts `postgres`, `redis`, `app1`, `app2`, and `nginx` on port `3000`. Only the instance holding the renewed Redis leader lock runs the simulator; both instances subscribe to Redis pub/sub for cross-instance fan-out and share sliding-window rate limits in Redis.

## Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `PORT` | No | `3000` | HTTP and WS listen port |
| `HOST` | No | `0.0.0.0` | Listen interface |
| `DATABASE_URL` | Yes | local Postgres | Postgres connection string (Neon or Supabase session pooler) |
| `JWT_SECRET` | Yes | random per boot | HS256 JWT signing secret |
| `ADMIN_EMAIL` | Yes | `admin@krikbuzz.live` | Seeded admin login email |
| `ADMIN_PASSWORD` | Yes | set in env | Seeded admin login password |
| `BALL_INTERVAL_MS` | No | `2400` | Drift-corrected delivery interval |
| `GEMINI_API_KEY` | No | empty | Primary LLM key (optional) |
| `GEMINI_MODEL` | No | empty | Gemini model ID from provider list |
| `GROQ_API_KEY` | No | empty | Secondary LLM key (optional) |
| `GROQ_MODEL` | No | empty | Groq model ID from provider list |
| `REDIS_URL` | No | empty | Enables leader lock, pub/sub fan-out, and Redis rate limits |
| `VAPID_PUBLIC_KEY` | No | generated | Web Push VAPID public key |
| `VAPID_PRIVATE_KEY` | No | generated | Web Push VAPID private key |
| `VAPID_SUBJECT` | No | `mailto:admin@krikbuzz.live` | Web Push VAPID subject |

## API Contract

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/health` | None | `{"status":"ok"}` with no DB dependency |
| `POST` | `/api/auth/signup` | None | `{email,password,name}` creates `fan`, returns `{token,user}` |
| `POST` | `/api/auth/login` | None | `{email,password}` rate limited, returns `{token,user}` |
| `GET` | `/api/matches` | None | Lists live match summary (`id: "demo"`) |
| `GET` | `/api/matches/:id/state` | None | Snapshot state, leaderboard, recent chat, summary |
| `GET` | `/api/matches/:id/balls?since=<seq>` | None | `{balls:[...]}` ascending where `seq > since` |
| `WS` | `/ws?matchId=<id>&since=<seq>` | None | Replay + live `{"type":"ball","seq":int,...}` stream |
| `POST` | `/api/matches/:id/predictions` | Bearer | `{innings,over,bucket}` (`0-5\|6-10\|11+`) |
| `GET` | `/api/matches/:id/leaderboard` | None | `{leaderboard:[{rank,userId,name,points}]}` |
| `POST` | `/api/matches/:id/chat` | Bearer | `{text}` (1..300 chars, 5/10s limit, moderated) |
| `POST` | `/api/matches/:id/ask` | None | `{question}` returns `{answer}` computed from stored balls |
| `POST` | `/api/matches/:id/simulate` | Admin | `{balls?:1..30}` advances simulator immediately |
| `GET` | `/api/push/vapid-key` | None | Returns VAPID public key for browser push |
| `POST` | `/api/push/subscribe` | Optional | Stores Web Push subscription for wicket alerts |

All errors follow `{"error":{"code":"...","message":"..."}}` with status codes `400`, `401`, `403`, `404`, `409`, `422`, and `429`.

## Tests & Verification

- Full test suite against live Neon Postgres (`npm test`): **23/23 passed** across 4 files:
  - `tests/unit/reducer-sim.test.ts` (7/7)
  - `tests/unit/ai.test.ts` (4/4)
  - `tests/unit/moderation.test.ts` (4/4)
  - `tests/integration/contract.test.ts` (8/8: health, signup/role-ignore/409, admin/401/403/simulate, 404/400, matches/balls ascending, ask exact score + prompt-injection refusal, chat 422/429, predictions lock/duplicate/scoring/leaderboard)
- Production load test (`npx tsx scripts/load.ts https://krikbuzz-live-15gk.onrender.com`):
  - `clients`: 50, `reconnected`: 10
  - `range`: `[62, 67]`
  - `gaps`: 0, `duplicates`: 0
  - `latencyMs`: p50 `2753`, p95 `2851`, max `2851` (includes client-to-server clock offset; p50-to-max spread is 98 ms across all 50 clients)
- Local load test (`npx tsx scripts/load.ts http://127.0.0.1:3000` against built `dist/server/index.js` backed by Neon Postgres):
  - `clients`: 50, `reconnected`: 10
  - `range`: `[14, 18]`
  - `gaps`: 0, `duplicates`: 0
  - `latencyMs`: p50 `303`, p95 `1653`, max `2814` (p95/max includes offline replay age for the 10 reconnected clients after two 2.4 s deliveries)
- Production build (`npm run build`) and typecheck (`npm run typecheck`) both exited 0.

## Deployment Notes (Render Free)

Deploy with `Dockerfile` and `render.yaml` on Render free tier. Render free web services sleep after 15 minutes without inbound traffic, so configure an external uptime monitor to ping `/api/health` every 5 minutes. Run one instance live on Render; demonstrate two instances locally through `docker compose up --build`.

## Assumptions

- `bcryptjs` is used instead of native `bcrypt` so installs and Alpine Docker builds work cleanly without `node-gyp`.
- Fictional teams are Mumbai Mavericks (`MUM`) and Bengaluru Blasters (`BLR`), 11 players each with 5 designated bowlers (max 4 overs each, no consecutive overs).
- Admin credentials are seeded idempotently from `ADMIN_EMAIL` and `ADMIN_PASSWORD` on migration.
- When `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` are omitted, ephemeral VAPID keys are generated in memory at boot.
- When no LLM keys are configured or calls exceed 2.5 s, deterministic templates and rule-based intent routing handle all traffic.
