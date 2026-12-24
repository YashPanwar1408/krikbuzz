# Krikbuzz Live

A real-time, mobile-first AI cricket match centre built with Node.js, WebSockets (`ws`), SQLite (`node:sqlite`), optional Redis Pub/Sub scaling, PWA offline scorecard caching, and Groq LLM integration.

## Overview

Krikbuzz Live simulates an always-live T20 fixture (`Mumbai v Delhi`, match id `demo`) delivering at least one ball every 2.5 seconds (`<= 3s`), fanning out every delivery over WebSockets in under a second, replaying missed balls gaplessly when a fan reconnects (`?since=<seq>`), scoring over-by-over predictions on a live leaderboard, moderating fan chat, and answering match questions strictly from persisted ball data.

## Setup

**Requirements:** Node.js `>= 22.13` (uses built-in `node:sqlite` and `node:test`).

```bash
git clone https://github.com/YashPanwar1408/krikbuzz.git
cd krikbuzz
npm install
cp .env.example .env
```

Edit `.env` with your own `SECRET`, admin credentials, and Groq `LLM_API_KEY`, then run:

```bash
npm test
npm start
```

Open `http://localhost:3000` in your browser.

> `.env` is loaded automatically on startup by `src/env.js` without overriding explicit process environment variables.

## Deployment

- **Recommended (Full WebSockets + Persistent Disk + Background Simulator):** Deploy via the included `Dockerfile` or `render.yaml` on **Render**, **Railway**, or **Fly.io** (single instance with persistent disk for `DB_FILE`, or multiple instances with `REDIS_URL`).
- **Vercel (`vercel.json` + `api/index.js`):** Included so the UI (`public/`) and REST API (`api/index.js`) deploy cleanly without `404 DEPLOYMENT_NOT_FOUND`. Note that Vercel serverless functions use ephemeral `/tmp` storage and cannot hold long-lived multi-client WebSocket broadcasts or background `setInterval` timers, so the client automatically switches to HTTP sync (`LIVE (HTTP Sync)`) when WebSockets are unavailable.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP and WebSocket server port |
| `SECRET` | random hex | HMAC-SHA256 signing secret for Bearer auth tokens |
| `ADMIN_EMAIL` | — | Email for the bootstrapped `admin` user |
| `ADMIN_PASSWORD` | — | Password for the bootstrapped `admin` user |
| `DB_FILE` | `krikbuzz.db` | SQLite database file path (or `:memory:` for tests) |
| `BALL_MS` | `2500` | Ball simulator interval in ms (clamped to `100..3000`) |
| `LLM_API_KEY` | — | Groq API key; falls back to deterministic templates if unset |
| `LLM_MODEL` | `openai/gpt-oss-20b` | Groq model (`openai/gpt-oss-20b`, `openai/gpt-oss-120b`, or `qwen/qwen3.8-27b`) |
| `LLM_URL` | `https://api.groq.com/openai/v1/chat/completions` | OpenAI-compatible chat completions endpoint |
| `REDIS_URL` | — | Optional Redis URL (`redis://127.0.0.1:6379`) for multi-instance WS fan-out |
| `SIMULATOR` | `true` | Set `false` on secondary instances when sharing DB + Redis |

## Test Logins

No default passwords or secrets are committed to this repository.

- **Demo Fan account:** No fan account is pre-seeded on startup. Click **Log in / Sign up → Sign up** in the UI (or call `POST /api/auth/signup`) with any display name, valid email (e.g. `fan@krikbuzz.test`), and a 6+ character password to create a `fan` account immediately.
- **Admin account:** Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in your local `.env` before running `npm start`. On boot, `src/server.js` upserts that user with `role = 'admin'` (password hashed with `scryptSync` and a per-user random 16-byte salt). Log in with those credentials to unlock the **⚡ Bowl Ball** UI button and `POST /api/matches/demo/simulate`.

## API & WebSocket Contract

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{ email, password, name }` → `201 { token, user }`
- `POST /api/auth/login` `{ email, password }` → `200 { token, user }`
- `GET /api/auth/me` (Bearer) → `200 { user }`
- `GET /api/matches` → `{ matches: [...] }`
- `GET /api/matches/:id/balls?since=<seq>` → `{ balls: [...] }`
- `WS /ws?matchId=demo&since=<seq>` → replays missed `"type": "ball"` events in `seq` order before live events
- `POST /api/matches/:id/predictions` (Bearer) `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`) → `201` (`409` if over started or already predicted)
- `GET /api/matches/:id/predictions` (Bearer) → `{ predictions: [...] }`
- `GET /api/matches/:id/leaderboard` → `{ leaderboard: [...] }`
- `GET /api/matches/:id/summaries` → `{ summaries: [...] }`
- `POST /api/matches/:id/chat` (Bearer) `{ text }` → `201` (`422` moderation block, `429` after 5 requests / 10s)
- `POST /api/matches/:id/ask` (Bearer) `{ question }` → `{ answer }`
- `POST /api/matches/:id/simulate` (Admin Bearer) → `200 { ball }` (`403` for non-admin)

## Feature Status

Checked directly against the current codebase:

| Requirement | Status | Implementation Notes |
| --- | --- | --- |
| **M1** Auth & roles | **Done** | HMAC Bearer auth, `scrypt` password hashing, server-enforced `fan`/`admin` roles (`src/server.js`) |
| **M2** Sequenced feed & scorecard | **Done** | Monotonic `seq` in SQLite; full-innings scorecard (`batters`, `bowlers`, `extras`, run-outs excluded from bowler wickets) (`src/match.js`) |
| **M3** Realtime WS & reconnect replay | **Done** | Synchronous SQLite replay + live set add in `/ws`; 50-client `<1s` and reconnect gapless tests pass (`test/app.test.js`) |
| **M4** Predictions & leaderboard | **Done** | One prediction per fan per over, locked on over start, atomic `10`/`3` scoring, live `over_scored` broadcast (`src/match.js`, `src/server.js`) |
| **M5** Fan chat, rate limit & moderation | **Done** | `5` messages / `10s` (`429`), blocklist + Groq moderation (`422`) (`src/server.js`, `src/ai.js`) |
| **M6** Grounded AI commentary & Q&A | **Done** | Non-blocking commentary with digit & outcome validator (`validCommentary`); intent-only `ask()` computing all numbers from SQLite (`src/ai.js`) |
| **M7** Responsive UI & accessibility | **Done** | Mobile-first tabbed dark-emerald UI, ARIA live regions, modal keyboard handling, loading/empty/error states (`public/index.html`) |
| **G1** Multi-instance WS via Redis pub/sub | **Partial** | Zero-dependency RESP2 pub/sub client implemented (`src/redis.js`) and tested against an in-test TCP mock; not yet integration-tested against a live external Redis daemon |
| **G2** AI innings summary (3 highlights) | **Done** | Triggered on innings end, stored in `summaries` table, broadcast over WS (`src/ai.js`, `src/match.js`) |
| **Bonus** Wicket notifications | **Partial** | Browser `Notification` API alert when tab is open; background server Web Push (VAPID) is **missing** |
| **Bonus** Offline PWA scorecard | **Done** | Manifest, Service Worker network-first shell + `/api/matches` caching, and `localStorage` snapshot (`public/sw.js`, `public/index.html`) |
| **Bonus** Voice "Ask the match" | **Done** | Web Speech API (`SpeechRecognition`) mic input and optional `speechSynthesis` read-aloud (`public/index.html`) |
| Multi-match scheduling | **Missing** | Scoped to the single always-live `demo` match (`Mumbai v Delhi`) |

## AI Usage Log

Honest breakdown of AI-assisted generation vs. manual configuration, inspection, and verification in this project:

- **AI-generated / refactored:**
  - Upgraded modular backend (`src/env.js`, `src/db.js`, `src/match.js`, `src/ai.js`, `src/redis.js`, `src/server.js`), mobile-first PWA client (`public/index.html`, `public/sw.js`, `public/manifest.webmanifest`, `public/icon.svg`), expanded `test/app.test.js`, `README.md`, and `ARCHITECTURE.md` using Antigravity (Gemini Hydrogen High).
- **Human-configured, reviewed, and verified:**
  - Provisioned local `.env` with a personal Groq API key and requested model configuration matching Groq's live `/openai/v1/models` list (`openai/gpt-oss-20b` with `reasoning_effort: 'low'` after verifying `llama-3.1-8b-instant` returned 404 on the account and `gpt-oss-20b` needed higher `max_tokens` for reasoning output).
  - Audited and drove fixes for five correctness bugs: full-innings scorecard invariants (`batter runs + extras === total`, `bowler legalBalls === legalBalls`), single-source striker/non-striker state across crease strip and scorecard, excluding run outs from bowler wicket totals, strict commentary outcome validation (`validCommentary` fallback to template on contradiction), and CSS `[hidden]` specificity hiding the auth button when signed in.
  - Verified live Groq commentary & moderation calls and ran `npm test` (`11/11` passing).
