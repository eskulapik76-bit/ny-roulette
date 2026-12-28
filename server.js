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
    let p = {};
    try { p = JSON.parse(body || '{}'); } catch {}
    const amount = Number(p.amount || 0);
    const pool = p.pool === 'hard' || amount >= 1000 ? 'hard' : 'normal';
    broadcast({ type: 'spin', pool, source: p.source || 'hook', name: String(p.name || '') });
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, pool }));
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
wss.on('connection', ws => {
  ws.send(JSON.stringify({ type: 'hello' }));
  ws.on('message', raw => {
    try {
      const m = JSON.parse(raw.toString());
      if (m.type === 'spin' || m.type === 'sound') broadcast(m);
    } catch {}
  });
});

server.listen(PORT, '0.0.0.0', () => console.log('ready on', PORT));