import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.TOKEN || 'change-me';
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID || '';
const TWITCH_ACCESS_TOKEN = process.env.TWITCH_ACCESS_TOKEN || '';
const TWITCH_BROADCASTER_ID = process.env.TWITCH_BROADCASTER_ID || '';
const TWITCH_POINTS_PER_VOTE = Math.max(1, Number(process.env.TWITCH_POINTS_PER_VOTE || 100));
const FILES = { '/': 'index.html', '/index.html': 'index.html', '/control': 'control.html' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }

  if (url.pathname === '/mark' && req.method === 'GET') {
    if (url.searchParams.get('token') !== TOKEN) { res.writeHead(403); return res.end('forbidden'); }
    const requestedId = url.searchParams.get('id');
    const entry = requestedId ? entries.get(requestedId) : [...entries.values()].reverse().find(e => e.done === null);
    if (!entry) { res.writeHead(404, { 'content-type':'application/json' }); return res.end(JSON.stringify({ ok:false, error:'no active quest' })); }
    const done = url.searchParams.get('done') === 'true' || url.searchParams.get('done') === '1';
    entry.done = done;
    broadcast({ type:'mark', id:entry.id, done, text:entry.text, who:entry.who, amountLabel:entry.amountLabel, pool:entry.pool, source:entry.source, penalty:entry.penalty });
    res.writeHead(200, { 'content-type':'application/json' });
    return res.end(JSON.stringify({ ok:true, id:entry.id, done }));
  }

  if (url.pathname === '/trigger' && req.method === 'POST') {
    if (url.searchParams.get('token') !== TOKEN) { res.writeHead(403); return res.end('forbidden'); }
    let body = '';
    for await (const ch of req) body += ch;
    let p = {}; try { p = JSON.parse(body || '{}'); } catch {}
    const amount = Number(p.amount || 0);
    const pool = p.pool === 'hard' || amount >= 1000 ? 'hard' : 'normal';
    const source = p.source || (p.points ? 'points' : 'donate');
    broadcast({
      type: 'spin',
      id: 'h' + Math.random().toString(36).slice(2) + Date.now().toString(36),
      pool, source, amount, name: String(p.name || '')
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, pool, source }));
  }

  const f = FILES[url.pathname];
  if (f) {
    try {
      const data = await readFile(new URL(f, import.meta.url));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(data);
    } catch {}
  }
  res.writeHead(404); res.end('404');
});

const wss = new WebSocketServer({ server, path: '/ws' });
function broadcast(m){
  const s = JSON.stringify(m);
  for (const c of wss.clients) if (c.readyState === 1) c.send(s);
}

const PASS = new Set(['picked','mark','reset','sound','state','blocked','askstate']);
const entries = new Map();

setInterval(() => {
  const now = Date.now();
  for (const entry of entries.values()){
    if (entry.done === null && entry.deadline && entry.deadline <= now){
      entry.done = false;
      broadcast({ type:'mark', id:entry.id, done:false, timeout:true, penalty:entry.penalty });
    }
  }
}, 500).unref();

async function createTwitchPoll(quest){
  const title = ('Получится выполнить квест? ' + quest.text).slice(0, 60);
  const response = await fetch('https://api.twitch.tv/helix/polls', {
    method:'POST',
    headers:{ 'Client-Id':TWITCH_CLIENT_ID, Authorization:'Bearer ' + TWITCH_ACCESS_TOKEN, 'Content-Type':'application/json' },
    body:JSON.stringify({ broadcaster_id:TWITCH_BROADCASTER_ID, title,
      choices:[{title:'Да, получится!'},{title:'Не получится'}], duration:60,
      channel_points_voting_enabled:true, channel_points_per_vote:TWITCH_POINTS_PER_VOTE })
  });
  if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + (await response.text()).slice(0,300));
}

wss.on('connection', ws => {
  ws.send(JSON.stringify({ type: 'hello' }));
  ws.send(JSON.stringify({ type: 'history', entries: [...entries.values()] }));
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.type === 'spin'){
      if (!m.id) m.id = 's' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      broadcast(m);
    } else if (m.type === 'picked'){
      entries.set(m.id, { id:m.id, text:m.text, who:m.who, amountLabel:m.amountLabel, pool:m.pool, timed:!!m.timed, timeLimit:m.timeLimit || 0, penalty:m.penalty || '', deadline:m.timed ? Date.now() + Math.max(10, Math.min(180, Number(m.timeLimit) || 30)) * 1000 : 0, done:null });
      m.deadline = entries.get(m.id).deadline;
      m.penalty = entries.get(m.id).penalty;
      while (entries.size > 40) entries.delete(entries.keys().next().value);
      broadcast(m);
      if (TWITCH_CLIENT_ID && TWITCH_ACCESS_TOKEN && TWITCH_BROADCASTER_ID) createTwitchPoll(m).catch(err => console.error('Twitch poll failed:', err.message));
    } else if (m.type === 'mark'){
      if (entries.has(m.id)) entries.get(m.id).done = !!m.done;
      broadcast(m);
    } else if (m.type === 'reset'){
      entries.clear(); broadcast(m);
    } else if (PASS.has(m.type)){
      broadcast(m);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => console.log('ready on', PORT));