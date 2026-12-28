import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.TOKEN || 'change-me';
const FILES = { '/': 'index.html', '/index.html': 'index.html', '/control': 'control.html' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }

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
      entries.set(m.id, { id:m.id, text:m.text, who:m.who, amountLabel:m.amountLabel, done:null });
      while (entries.size > 40) entries.delete(entries.keys().next().value);
      broadcast(m);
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