const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const Redis = require('ioredis');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is required');
const SECRET = process.env.JWT_SECRET;
const ADMIN_EMAILS = new Set((process.env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
const LLM_URL = process.env.LLM_BASE_URL;
const LLM_KEY = process.env.LLM_API_KEY;
const LLM_MODEL = process.env.LLM_MODEL || 'gpt-4o-mini';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const app = express();
const configuredOrigins = new Set((process.env.FRONTEND_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean));
const explicitOrigins = new Set([
  'https://accio-two-lac.vercel.app',
  'https://accio-eqg7qsmye-diyas-projects-5a84d372.vercel.app'
]);
// Restrict previews to this project's Vercel deployment naming scheme, not every *.vercel.app site.
const vercelPreviewOrigin = /^https:\/\/accio-[a-z0-9-]+-diyas-projects-5a84d372\.vercel\.app$/;
const localhostOrigin = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;
function allowedOrigin(origin) {
  return Boolean(origin) && (explicitOrigins.has(origin) || configuredOrigins.has(origin) || vercelPreviewOrigin.test(origin) || localhostOrigin.test(origin));
}
function applyCors(res, origin) {
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
}
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigin(origin)) applyCors(res, origin);
  // The app authenticates with Bearer tokens, not cookies, so credentials are intentionally not enabled.
  if (req.method === 'OPTIONS') return origin && !allowedOrigin(origin) ? res.sendStatus(403) : res.sendStatus(204);
  next();
});
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function initialData() {
  return { users: [], balls: [], predictions: [], chat: [], summaries: [], nextSeq: 1 };
}
let db;
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { db = initialData(); }
for (const key of Object.keys(initialData())) if (db[key] === undefined) db[key] = initialData()[key];
function save() { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); }
function newCycle() { return { id: `match_${Date.now()}`, innings: 1, status: 'LIVE', batting: 'India', bowling: 'Australia', target: null, firstInningsRuns: null, striker: 0, nonStriker: 1, nextBatter: 2, bowlerIndex: 0, bowlingFigures: {} }; }
if (!db.activeCycle) { db.activeCycle = newCycle(); save(); }
for (const [key, value] of Object.entries(newCycle())) if (db.activeCycle[key] === undefined) db.activeCycle[key] = value;

const match = {
  id: 'demo', status: 'LIVE', title: 'India vs Australia', venue: 'Krikbuzz Arena, Mumbai',
  teams: [{ name: 'India', short: 'IND' }, { name: 'Australia', short: 'AUS' }],
  innings: 1, batting: 'India', target: null
};
function syncMatch() { Object.assign(match, { innings: db.activeCycle.innings, status: db.activeCycle.status, batting: db.activeCycle.batting, bowling: db.activeCycle.bowling, target: db.activeCycle.target, cycleId: db.activeCycle.id }); }
function stats() {
  const balls = db.balls.filter(b => b.matchId === 'demo' && b.cycleId === db.activeCycle.id && b.innings === db.activeCycle.innings);
  const runs = balls.reduce((sum, b) => sum + b.runs, 0);
  const wickets = balls.filter(b => b.wicket).length;
  const legal = balls.filter(legalBall).length;
  const runRate = legal ? (runs / (legal / 6)).toFixed(2) : '0.00';
  return { runs, wickets, legal, over: `${Math.floor(legal / 6)}.${legal % 6}`, runRate, balls };
}
function legalBall(ball) { return !['wide', 'noball'].includes(ball.extra); }
function matchPayload() { syncMatch(); const s = stats(); const needed = match.target ? Math.max(0, match.target - s.runs) : null; const left = Math.max(0, 120 - s.legal); return { ...match, score: `${s.runs}/${s.wickets}`, overs: s.over, legalBalls: s.legal, runRate: s.runRate, requiredRunRate: needed !== null && left ? (needed / (left / 6)).toFixed(2) : null, lastSeq: db.nextSeq - 1 }; }
function bucketFor(runs) { return runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+'; }
function nextPredictableOver() { const legal = stats().legal; return Math.floor(legal / 6) + 1 + (legal % 6 ? 1 : 0); }
function scoreCompletedOvers() {
  const byOver = {};
  db.balls.filter(b => b.matchId === 'demo' && b.cycleId === db.activeCycle.id && b.innings === db.activeCycle.innings).forEach(b => { (byOver[b.over + 1] ||= []).push(b); });
  db.predictions.filter(p => !p.scored && p.cycleId === db.activeCycle.id && p.innings === db.activeCycle.innings).forEach(p => {
    const deliveries = byOver[p.over];
    const legal = deliveries?.filter(legalBall).length || 0;
    if (legal < 6) return;
    const actualBucket = bucketFor(deliveries.reduce((sum, b) => sum + b.runs, 0));
    const distance = Math.abs(['0-5','6-10','11+'].indexOf(p.bucket) - ['0-5','6-10','11+'].indexOf(actualBucket));
    p.points = distance === 0 ? 10 : distance === 1 ? 3 : 0; p.actualBucket = actualBucket; p.scored = true;
  });
}

function auth(required = true) {
  return (req, res, next) => {
    const raw = req.headers.authorization || '';
    const token = raw.startsWith('Bearer ') ? raw.slice(7) : null;
    if (!token) return required ? res.status(401).json({ error: 'Authentication required' }) : next();
    try { req.user = jwt.verify(token, SECRET); next(); }
    catch { return res.status(401).json({ error: 'Invalid or expired token' }); }
  };
}
async function moderate(text) {
  // Prefer the configured provider; the fallback fails closed only for clear abuse.
  const verdict = await llm(`Classify this single chat message as SAFE or BLOCK for abuse, hate, threats, harassment, sexual content, or profanity. Reply exactly SAFE or BLOCK. Message: ${JSON.stringify(text)}`);
  if (verdict) return /^SAFE\b/i.test(verdict) ? 'SAFE' : 'BLOCK';
  return /(hate\s*(you|all)|kill\s*(you|yourself)|idiot|moron|abuse|slur|fuck|bitch)/i.test(text) ? 'BLOCK' : 'SAFE';
}
function findMatch(req, res, next) { if (req.params.id !== 'demo') return res.status(404).json({ error: 'Match not found' }); next(); }

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
app.post('/api/auth/signup', async (req, res) => {
  const { email, password, name } = req.body || {};
  if (!email || !password || !name) return res.status(400).json({ error: 'email, password and name are required' });
  if (db.users.some(u => u.email.toLowerCase() === String(email).toLowerCase())) return res.status(409).json({ error: 'Email already registered' });
  const normalizedEmail = String(email).toLowerCase();
  const user = { id: `u_${Date.now()}`, email: normalizedEmail, name: String(name), passwordHash: await bcrypt.hash(String(password), 10), role: ADMIN_EMAILS.has(normalizedEmail) ? 'admin' : 'fan' };
  db.users.push(user); save();
  const safe = { id: user.id, email: user.email, name: user.name, role: user.role };
  res.status(201).json({ token: jwt.sign(safe, SECRET, { expiresIn: '7d' }), user: safe });
});
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {}; const user = db.users.find(u => u.email === String(email).toLowerCase());
  if (!user || !await bcrypt.compare(String(password || ''), user.passwordHash)) return res.status(401).json({ error: 'Invalid email or password' });
  const safe = { id: user.id, email: user.email, name: user.name, role: user.role };
  res.json({ token: jwt.sign(safe, SECRET, { expiresIn: '7d' }), user: safe });
});
app.get('/api/matches', (req, res) => res.json({ matches: [matchPayload()] }));
app.get('/api/matches/:id/balls', findMatch, (req, res) => {
  const since = Math.max(0, Number.parseInt(req.query.since, 10) || 0);
  res.json({ balls: db.balls.filter(b => b.matchId === req.params.id && b.seq > since) });
});
app.post('/api/matches/:id/predictions', auth(), findMatch, (req, res) => {
  const { innings, over, bucket } = req.body || {};
  if (!Number.isInteger(innings) || !Number.isInteger(over) || !['0-5', '6-10', '11+'].includes(bucket)) return res.status(400).json({ error: 'innings, over and a valid bucket are required' });
  if (innings !== db.activeCycle.innings || over !== nextPredictableOver() || db.activeCycle.status !== 'LIVE') return res.status(409).json({ error: `Predictions are locked; only over ${nextPredictableOver()} is open.` });
  const existing = db.predictions.find(p => p.userId === req.user.id && p.matchId === req.params.id && p.cycleId === db.activeCycle.id && p.innings === innings && p.over === over);
  if (existing) return res.status(409).json({ error: 'One prediction per fan per over.' });
  const prediction = { id: `p_${Date.now()}`, userId: req.user.id, userName: req.user.name, matchId: req.params.id, cycleId: db.activeCycle.id, innings, over, bucket, createdAt: new Date().toISOString(), points: 0, scored: false };
  db.predictions.push(prediction); save(); res.status(201).json({ prediction });
});
app.get('/api/matches/:id/leaderboard', findMatch, (req, res) => {
  const board = Object.values(db.predictions.filter(p => p.cycleId === db.activeCycle.id).reduce((a, p) => { if (!a[p.userId]) a[p.userId] = { userId: p.userId, name: p.userName, points: 0, predictions: 0 }; a[p.userId].points += p.points; a[p.userId].predictions++; return a; }, {})).sort((a,b) => b.points-a.points || b.predictions-a.predictions);
  res.json({ leaderboard: board });
});
app.post('/api/matches/:id/chat', auth(), findMatch, async (req, res) => {
  const text = String(req.body?.text || '').trim(); if (!text || text.length > 500) return res.status(400).json({ error: 'Chat text must be 1–500 characters' });
  const recent = db.chat.filter(c => c.matchId === req.params.id && c.userId === req.user.id && Date.now() - new Date(c.createdAt).getTime() < 10000);
  if (recent.length >= 5) return res.status(429).json({ error: 'Slow down: maximum 5 messages per 10 seconds.' });
  if (await moderate(text) === 'BLOCK') return res.status(422).json({ error: 'Message held by AI moderation' });
  const message = { id: `c_${Date.now()}`, matchId: req.params.id, userId: req.user.id, name: req.user.name, text, createdAt: new Date().toISOString() }; db.chat.push(message); save(); broadcast({ type: 'chat', message }); res.status(201).json({ message });
});
app.get('/api/matches/:id/chat', findMatch, (req,res) => res.json({ messages: db.chat.filter(c => c.matchId === req.params.id).slice(-50) }));
app.post('/api/matches/:id/ask', findMatch, (req, res) => {
  const question = String(req.body?.question || '').trim(); if (!question) return res.status(400).json({ error: 'question is required' });
  const s = stats();
  const batters = {}; const boundaries = {}; let extras = 0;
  s.balls.forEach(b => { if (b.batter) batters[b.batter] = (batters[b.batter] || 0) + b.batterRuns; });
  s.balls.forEach(b => { if (b.batterRuns === 4 || b.batterRuns === 6) boundaries[b.batter] = (boundaries[b.batter] || 0) + 1; if (b.extra) extras += b.runs; });
  const leaders = Object.entries(batters).sort((a,b) => b[1] - a[1]);
  const topBoundary = Object.entries(boundaries).sort((a,b) => b[1] - a[1])[0];
  const named = Object.entries(batters).find(([name]) => question.toLowerCase().includes(name.toLowerCase()));
  const current = matchPayload();
  const answer = /top scorer|most runs|highest scorer/i.test(question) ? (leaders.length ? `${leaders[0][0]} is the top scorer with ${leaders[0][1]} runs.` : 'The stored match data cannot identify a top scorer yet.') : /most boundaries|highest boundaries/i.test(question) ? (topBoundary ? `${topBoundary[0]} has the most boundaries: ${topBoundary[1]}.` : 'The stored match data has no boundaries yet.') : /target|required run rate/i.test(question) ? (current.target ? `The target is ${current.target}; the required run rate is ${current.requiredRunRate}.` : 'There is no target until the first innings ends.') : /result|who won/i.test(question) ? (current.status === 'COMPLETED' ? current.result : 'The match is not completed yet.') : /extras/i.test(question) ? `Extras recorded in this innings: ${extras}.` : named && /score|runs/i.test(question) ? `${named[0]} has scored ${named[1]} runs.` : /score|run rate|runs|over/i.test(question) ? `${current.batting} are ${s.runs}/${s.wickets} after ${s.over} overs, at a run rate of ${s.runRate}.` : /wicket/i.test(question) ? `${current.batting} have lost ${s.wickets} wicket${s.wickets === 1 ? '' : 's'} so far.` : 'The stored match data cannot answer that question. Try score, wickets, run rate, top scorer, boundaries, extras, target, or result.';
  res.json({ answer });
});
app.get('/api/matches/:id/summary', findMatch, (req, res) => {
  const summary = db.summaries.filter(s => s.matchId === req.params.id).at(-1);
  if (!summary) return res.status(404).json({ error: 'No completed innings summary yet.' });
  res.json({ summary });
});
app.post('/api/matches/:id/simulate', auth(), findMatch, (req,res) => { if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' }); const ball = simulateBall(); res.status(201).json({ ball }); });
// Client-side routes remain shareable on a static deployment.
app.get(['/', '/login', '/signup', '/predict', '/chat', '/ask'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const server = http.createServer(app); const wss = new WebSocket.Server({ noServer: true });
function broadcastLocal(message) {
  const text = JSON.stringify(message);
  wss.clients.forEach(client => {
    if (client.readyState !== WebSocket.OPEN || client.matchId !== 'demo') return;
    if (client.replaying) { client.pending.push(message); return; }
    // A slow consumer must not accumulate unbounded delivery buffers or impact all fans.
    if (client.bufferedAmount > 1024 * 1024) return client.terminate();
    client.send(text);
  });
}
// Set REDIS_URL to fan each event out through Redis. Every Node instance subscribes,
// so connected fans receive the same event regardless of which instance they joined.
let redisPublisher = null;
if (process.env.REDIS_URL) {
  const redisSubscriber = new Redis(process.env.REDIS_URL, { lazyConnect: true });
  redisPublisher = new Redis(process.env.REDIS_URL, { lazyConnect: true });
  Promise.all([redisSubscriber.connect(), redisPublisher.connect()]).then(async () => {
    await redisSubscriber.subscribe('krikbuzz:match-events');
    redisSubscriber.on('message', (_channel, text) => broadcastLocal(JSON.parse(text)));
    console.log('Redis pub/sub enabled for WebSocket fan-out');
  }).catch(error => { console.error('Redis unavailable; using local fan-out:', error.message); redisPublisher = null; });
}
function broadcast(message) { if (redisPublisher?.status === 'ready') redisPublisher.publish('krikbuzz:match-events', JSON.stringify(message)); else broadcastLocal(message); }
server.on('upgrade', (req, socket, head) => {
  // Browser WebSocket handshakes include Origin; accept only the same frontend origins as HTTP.
  if (req.headers.origin && !allowedOrigin(req.headers.origin)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy(); }
  const url = new URL(req.url, `http://${req.headers.host}`); if (url.pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, ws => {
    ws.matchId = url.searchParams.get('matchId') || 'demo'; const since = Math.max(0, Number(url.searchParams.get('since') || 0));
    // ws is already in wss.clients after handleUpgrade. Queue live messages while replaying,
    // then de-duplicate and flush them after the ordered historical snapshot.
    ws.replaying = true; ws.pending = []; let highest = since;
    db.balls.filter(b => b.matchId === ws.matchId && b.seq > since).sort((a,b) => a.seq - b.seq).forEach(b => { highest = b.seq; ws.send(JSON.stringify({ type: 'ball', ...b })); });
    ws.replaying = false;
    ws.pending.sort((a,b) => (a.seq || 0) - (b.seq || 0)).forEach(message => { if (message.type !== 'ball' || message.seq > highest) { if (message.type === 'ball') highest = message.seq; ws.send(JSON.stringify(message)); } });
    ws.pending = [];
    ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); wss.emit('connection', ws, req);
  });
});
setInterval(() => wss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; ws.ping(); }), 30000).unref();
const outcomes = [{runs:0},{runs:1},{runs:1},{runs:2},{runs:3},{runs:4},{runs:4},{runs:6},{wicket:true},{extra:'wide',runs:1},{extra:'noball',runs:1},{extra:'bye',runs:1},{extra:'legbye',runs:1}];
const lineups = { India: ['Rohit Sharma', 'Shubman Gill', 'Virat Kohli', 'Suryakumar Yadav', 'Rishabh Pant', 'Hardik Pandya', 'Ravindra Jadeja', 'Kuldeep Yadav', 'Jasprit Bumrah', 'Mohammed Siraj', 'Arshdeep Singh'], Australia: ['David Warner', 'Travis Head', 'Mitchell Marsh', 'Steve Smith', 'Glenn Maxwell', 'Marcus Stoinis', 'Tim David', 'Pat Cummins', 'Mitchell Starc', 'Adam Zampa', 'Josh Hazlewood'] };
const bowlingUnits = { India: ['Jasprit Bumrah', 'Mohammed Siraj', 'Kuldeep Yadav', 'Hardik Pandya', 'Ravindra Jadeja'], Australia: ['Pat Cummins', 'Mitchell Starc', 'Josh Hazlewood', 'Adam Zampa', 'Marcus Stoinis'] };
// This is the local AI adapter. It derives a single line strictly from delivery fields;
// replacing it with a hosted LLM does not affect delivery persistence or websocket latency.
function aiCommentary(ball) {
  if (ball.wicket) return `OUT! ${ball.batter} departs — a breakthrough from ball ${ball.over}.${ball.ball}.`;
  if (ball.extra === 'wide') return 'Wide ball — an extra added without a legal delivery.';
  if (ball.runs === 6) return `SIX! ${ball.batter} clears the boundary with authority.`;
  if (ball.runs === 4) return `FOUR! ${ball.batter} finds the gap.`;
  if (ball.runs === 0) return `Dot ball to ${ball.batter}; no run added.`;
  return `${ball.batter} takes ${ball.runs} run${ball.runs === 1 ? '' : 's'}.`;
}
async function llm(prompt) {
  if (!LLM_URL || !LLM_KEY) return null;
  try { const r = await fetch(LLM_URL, { method: 'POST', headers: { authorization: `Bearer ${LLM_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: LLM_MODEL, messages: [{ role: 'user', content: prompt }], temperature: 0.2, max_tokens: 60 }) }); const j = await r.json(); return r.ok ? j.choices?.[0]?.message?.content?.trim() : null; } catch { return null; }
}
function createInningsSummary() {
  const s = stats();
  const events = [...s.balls].sort((a, b) => (b.runs + (b.wicket ? 7 : 0)) - (a.runs + (a.wicket ? 7 : 0)));
  const highlights = events.slice(0, 3).map(b => b.wicket ? `${b.over}.${b.ball}: wicket — ${b.batter} was dismissed.` : `${b.over}.${b.ball}: ${b.batter} hit ${b.runs} run${b.runs === 1 ? '' : 's'}.`);
  while (highlights.length < 3) highlights.push('No further recorded highlight.');
  const summary = { id: `s_${Date.now()}`, matchId: 'demo', cycleId: db.activeCycle.id, innings: db.activeCycle.innings, createdAt: new Date().toISOString(), text: `${db.activeCycle.batting} finished on ${s.runs}/${s.wickets} from ${s.over} overs at ${s.runRate} runs per over.`, highlights };
  db.summaries.push(summary); save(); broadcast({ type: 'innings_summary', summary }); return summary;
}
function finishInnings(s) {
  createInningsSummary(); db.activeCycle.status = 'INNINGS_BREAK';
  if (db.activeCycle.innings === 1) {
    db.activeCycle.firstInningsRuns = s.runs; db.activeCycle.target = s.runs + 1; save(); broadcast({ type: 'match_status', match: matchPayload() });
    setTimeout(() => { Object.assign(db.activeCycle, { innings: 2, status: 'LIVE', striker: 0, nonStriker: 1, nextBatter: 2, bowlerIndex: 0, bowlingFigures: {} }); [db.activeCycle.batting, db.activeCycle.bowling] = [db.activeCycle.bowling, db.activeCycle.batting]; save(); broadcast({ type: 'match_status', match: matchPayload() }); }, 9000);
  } else {
    const won = s.runs >= db.activeCycle.target; const result = won ? `${db.activeCycle.batting} won by ${10 - s.wickets} wickets` : `${db.activeCycle.bowling} won by ${db.activeCycle.target - 1 - s.runs} runs`;
    db.activeCycle.status = 'COMPLETED'; db.activeCycle.result = result; save(); broadcast({ type: 'match_status', match: { ...matchPayload(), result } });
    setTimeout(() => { db.activeCycle = newCycle(); save(); broadcast({ type: 'match_status', match: matchPayload() }); }, 12000);
  }
}
function simulateBall() {
  if (db.activeCycle.status !== 'LIVE') return null;
  const s = stats(), outcome = outcomes[Math.floor(Math.random() * outcomes.length)], cycle = db.activeCycle;
  const lineup = lineups[cycle.batting], bowlers = bowlingUnits[cycle.bowling], batter = lineup[cycle.striker], bowler = bowlers[cycle.bowlerIndex % bowlers.length];
  const extra = outcome.extra || null, wicket = Boolean(outcome.wicket), runs = outcome.runs || 0, batterRuns = extra === 'wide' || extra === 'noball' || extra === 'bye' || extra === 'legbye' ? 0 : runs;
  const ball = { type: 'ball', matchId: 'demo', cycleId: cycle.id, innings: cycle.innings, seq: db.nextSeq++, over: Math.floor(s.legal / 6), ball: (s.legal % 6) + 1, runs, batterRuns, batter, nonStriker: lineup[cycle.nonStriker], bowler, wicket, dismissal: wicket ? 'bowled' : null, extra, timestamp: new Date().toISOString() };
  // Delivery persistence and fan-out happen first. Commentary generation is independent of the live path.
  db.balls.push(ball);
  const figure = cycle.bowlingFigures[bowler] ||= { balls: 0, runs: 0, wickets: 0 }; figure.runs += runs; if (legalBall(ball)) figure.balls++; if (wicket) figure.wickets++;
  if (wicket) { cycle.striker = cycle.nextBatter++; } else if (runs % 2 === 1) [cycle.striker, cycle.nonStriker] = [cycle.nonStriker, cycle.striker];
  if (legalBall(ball) && (s.legal + 1) % 6 === 0) { [cycle.striker, cycle.nonStriker] = [cycle.nonStriker, cycle.striker]; cycle.bowlerIndex++; }
  scoreCompletedOvers(); const updated = stats(); ball.score = `${updated.runs}/${updated.wickets}`; ball.overs = updated.over; ball.runRate = updated.runRate; ball.bowlerFigures = cycle.bowlingFigures;
  ball.commentary = aiCommentary(ball);
  // Historical deliveries are retained so any reconnecting client can replay by global sequence.
  save(); broadcast(ball);
  // Optional OpenAI-compatible provider runs after persistence and initial fan-out.
  llm(`Write one cricket commentary line from only this JSON. Do not add facts: ${JSON.stringify({ over: ball.over, ball: ball.ball, runs: ball.runs, extra: ball.extra, wicket: ball.wicket, batter: ball.batter })}`).then(text => { if (text) { ball.commentary = text.slice(0, 240); save(); broadcast({ type: 'commentary', seq: ball.seq, commentary: ball.commentary }); } });
  if (updated.legal >= 120 || updated.wickets >= 10 || (db.activeCycle.innings === 2 && updated.runs >= db.activeCycle.target)) setImmediate(() => finishInnings(updated));
  return ball;
}
setInterval(simulateBall, 3000);
server.listen(PORT, () => console.log(`Krikbuzz Live listening on http://localhost:${PORT}`));
