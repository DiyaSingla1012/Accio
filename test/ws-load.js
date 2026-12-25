const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const WebSocket = require('ws');

const port = 3189, total = 50, data = path.join(__dirname, '.ws-load-data.json');
try { fs.unlinkSync(data); } catch {}
const server = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: String(port), JWT_SECRET: 'ws-test-secret', ADMIN_EMAILS: 'admin@krikbuzz.test', DATA_FILE: data }, stdio: 'ignore' });
const delay = ms => new Promise(r => setTimeout(r, ms));
async function ready() { for(let i=0;i<40;i++){ try { if((await fetch(`http://127.0.0.1:${port}/api/health`)).ok)return; } catch{} await delay(100); } throw Error('server did not start'); }
async function main() {
  await ready(); const sign = await fetch(`http://127.0.0.1:${port}/api/auth/signup`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'admin@krikbuzz.test',password:'password123',name:'Admin'})}).then(r=>r.json());
  const received = Array.from({length:total},()=>[]); const sockets = received.map((list,i)=>new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=999999`));
  await Promise.all(sockets.map(ws=>new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject)})));
  sockets.forEach((ws,i)=>ws.on('message',raw=>{const x=JSON.parse(raw);if(x.type==='ball')received[i].push({seq:x.seq,at:Date.now()})}));
  const started=Date.now(); const ball=await fetch(`http://127.0.0.1:${port}/api/matches/demo/simulate`,{method:'POST',headers:{authorization:`Bearer ${sign.token}`}}).then(r=>r.json());
  await delay(750); sockets.forEach(ws=>ws.close());
  const expected=ball.ball.seq; const failures=received.filter(x=>x.length!==1||x[0].seq!==expected||x[0].at-started>1000).length;
  if(failures) throw Error(`${failures}/${total} clients missed, duplicated, reordered, or received late delivery ${expected}`);
  console.log(`PASS: ${total}/${total} clients received seq ${expected} within ${Math.max(...received.map(x=>x[0].at-started))}ms`);
}
main().catch(e=>{console.error('FAIL:',e.message);process.exitCode=1}).finally(()=>setTimeout(()=>{server.kill();try{fs.unlinkSync(data)}catch{}},100));
