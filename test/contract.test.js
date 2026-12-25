const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const port = 3178;
const dataFile = path.join(__dirname, '.contract-data.json');
let server;
test.before(async () => {
  try { fs.unlinkSync(dataFile); } catch {}
  server = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: String(port), JWT_SECRET: 'test-secret', DATA_FILE: dataFile } });
  for (let i = 0; i < 30; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Test server did not start');
});
test.after(() => { server.kill(); try { fs.unlinkSync(dataFile); } catch {} });
test('health and match contract are available', async () => {
  const health = await fetch(`http://localhost:${port}/api/health`).then(r => r.json());
  assert.deepEqual(health, { status: 'ok' });
  const matches = await fetch(`http://localhost:${port}/api/matches`).then(r => r.json());
  assert.equal(matches.matches[0].id, 'demo');
  assert.match(matches.matches[0].score, /^\d+\/\d+$/);
});
test('signup creates a fan and admin endpoint rejects it', async () => {
  const signup = await fetch(`http://localhost:${port}/api/auth/signup`, { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ email: `fan${Date.now()}@example.com`, password: 'password123', name: 'Fan' }) }).then(r => r.json());
  assert.equal(signup.user.role, 'fan');
  const res = await fetch(`http://localhost:${port}/api/matches/demo/simulate`, { method: 'POST', headers: { authorization: `Bearer ${signup.token}` } });
  assert.equal(res.status, 403);
});
