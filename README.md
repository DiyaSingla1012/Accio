# Krikbuzz Live

Real-time cricket match centre with an always-running `demo` match.

## Run

```powershell
npm install
npm start
```

Open `http://localhost:3000`. Shareable UI routes: `/login`, `/signup`, `/predict`, `/chat`, and `/ask`.

To permit an explicit server-side admin account, configure an email allow-list before signup:

```powershell
$env:ADMIN_EMAILS="admin@example.com"
$env:JWT_SECRET="use-a-long-random-secret-in-production"
npm start
```

Public signup always creates a `fan`; token roles are checked by the API for admin-only simulation.

## Reconnect and replay

Every stored delivery has a monotonic `seq`. The browser retains its newest sequence and reconnects to `/ws?matchId=demo&since=<lastSeq>`. The hub first sends every stored delivery with a higher sequence in order, then joins the fan to live broadcasts. REST recovery is `GET /api/matches/demo/balls?since=<seq>`.

## AI guardrails

The commentary adapter derives its one line only from ball fields. Q&A calculates its answers from stored balls; unsupported questions explicitly refuse rather than inventing statistics. Moderation runs before chat persistence and fan-out.

## Scale

Set `REDIS_URL` on every Node instance to publish match events through `krikbuzz:match-events`; each instance subscribes and fans out to its local sockets. At 100,000 fans, socket memory and outbound bandwidth break first. Use stateless instances behind a WebSocket-aware load balancer, Redis/managed pub-sub, backpressure, and a shared database rather than the local JSON demo store.

## PWA and alerts

The shell and recent scorecard responses are cached by a service worker. The header alert control enables wicket notifications while connected. Voice input is available on `/ask` where Web Speech is supported.

## Verification

```powershell
npm test          # API/auth smoke contract tests
npm run test:ws   # 50 concurrent WebSocket clients, ordering/duplicates/latency
```

The latest local 50-client run delivered one simulated sequence to all 50 clients within 9 ms. This is a local test, not a claim of 100,000-fan capacity.

## Vercel static frontend

Deploy the frontend as a separate Vercel project with **Root Directory** set to `public` and **Framework Preset** set to `Other`. The Vercel configuration is intentionally inside `public/vercel.json`; it uses `.` as the static output directory and SPA rewrites for the client routes. Leave Build Command and Install Command empty/overridden so Vercel does not run Node/Express. Render remains the API and WebSocket host.

## Environment

`JWT_SECRET` is mandatory in production. `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL` enable an OpenAI-compatible provider for post-delivery commentary and moderation; deterministic, safe fallbacks keep local demo mode running when no provider is configured. `REDIS_URL` enables cross-instance WebSocket pub/sub. `DATA_FILE` chooses the local demo persistence file.
