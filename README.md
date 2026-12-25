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
