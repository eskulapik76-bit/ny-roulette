import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocket, WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.TOKEN || 'change-me';
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID || '';
const TWITCH_ACCESS_TOKEN = process.env.TWITCH_ACCESS_TOKEN || '';
const TWITCH_BROADCASTER_ID = process.env.TWITCH_BROADCASTER_ID || '';
const TWITCH_POINTS_PER_VOTE = Math.max(1, Number(process.env.TWITCH_POINTS_PER_VOTE || 100));
const TWITCH_REDEEM_CLIENT_ID = process.env.TWITCH_REDEEM_CLIENT_ID || '';
const TWITCH_REDEEM_CLIENT_SECRET = process.env.TWITCH_REDEEM_CLIENT_SECRET || '';
const TWITCH_REWARD_TITLE = process.env.TWITCH_REWARD_TITLE || 'Квест — 3000 баллов';
const TWITCH_REDIRECT_URI = 'https://ny-roulette.onrender.com/twitch/callback';
let twitchAccessToken = process.env.TWITCH_ACCESS_TOKEN || '';
let twitchRedeemAccessToken = process.env.TWITCH_REDEEM_ACCESS_TOKEN || '';
let twitchRedeemRefreshToken = process.env.TWITCH_REDEEM_REFRESH_TOKEN || '';
let twitchUserId = process.env.TWITCH_BROADCASTER_ID || '';
let twitchRewardId = process.env.TWITCH_REWARD_ID || '';
let twitchSocket = null;
const FILES = { '/': 'index.html', '/index.html': 'index.html', '/control': 'control.html' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }

  if (url.pathname === '/twitch/connect') {
    console.log('Twitch OAuth connect requested; client configured:', !!TWITCH_REDEEM_CLIENT_ID, 'secret configured:', !!TWITCH_REDEEM_CLIENT_SECRET);
    if (!TWITCH_REDEEM_CLIENT_ID || !TWITCH_REDEEM_CLIENT_SECRET) { res.writeHead(503); return res.end('Add TWITCH_REDEEM_CLIENT_ID and TWITCH_REDEEM_CLIENT_SECRET in Render Environment first.'); }
    const auth = new URL('https://id.twitch.tv/oauth2/authorize');
    auth.search = new URLSearchParams({ client_id:TWITCH_REDEEM_CLIENT_ID, redirect_uri:TWITCH_REDIRECT_URI, response_type:'code', scope:'channel:read:redemptions channel:manage:polls', force_verify:'true' });
    res.writeHead(302, { location:auth.toString() }); return res.end();
  }

  if (url.pathname === '/twitch/callback') {
    const code = url.searchParams.get('code');
    if (!code) { res.writeHead(400); return res.end('Twitch authorization cancelled.'); }
    const r = await fetch('https://id.twitch.tv/oauth2/token', { method:'POST', headers:{'content-type':'application/x-www-form-urlencoded'}, body:new URLSearchParams({ client_id:TWITCH_REDEEM_CLIENT_ID, client_secret:TWITCH_REDEEM_CLIENT_SECRET, code, grant_type:'authorization_code', redirect_uri:TWITCH_REDIRECT_URI }) });
    const d = await r.json();
    if (!r.ok) { res.writeHead(502); return res.end('Twitch auth failed; check Render Logs.'); }
    twitchRedeemAccessToken=d.access_token; twitchRedeemRefreshToken=d.refresh_token||'';
    const u=await fetch('https://api.twitch.tv/helix/users',{headers:{'Client-Id':TWITCH_REDEEM_CLIENT_ID,Authorization:'Bearer '+twitchRedeemAccessToken}}); const ud=await u.json();
    const authorizedUserId=ud.data?.[0]?.id||'';
    if (twitchUserId && twitchUserId !== authorizedUserId) { res.writeHead(403); return res.end('Authorize with the same Twitch channel as TWITCH_BROADCASTER_ID.'); }
    twitchUserId=authorizedUserId;
    const rr=await fetch('https://api.twitch.tv/helix/channel_points/custom_rewards?broadcaster_id='+twitchUserId,{headers:{'Client-Id':TWITCH_REDEEM_CLIENT_ID,Authorization:'Bearer '+twitchRedeemAccessToken}}); const rd=await rr.json();
    twitchRewardId=rd.data?.find(x=>x.title===TWITCH_REWARD_TITLE)?.id||'';
    if (!twitchUserId || !twitchRewardId) { res.writeHead(400); return res.end('Reward not found. Check its exact title and Twitch OAuth permissions.'); }
    await connectTwitchEvents();
    res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
    return res.end('<h2>Twitch authorized</h2><p>Copy these values to Render → Environment. Keep this page private.</p><pre>TWITCH_REDEEM_ACCESS_TOKEN='+twitchRedeemAccessToken+'\nTWITCH_REDEEM_REFRESH_TOKEN='+twitchRedeemRefreshToken+'\nTWITCH_REWARD_ID='+twitchRewardId+'</pre>');
  }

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

async function connectTwitchEvents(){
  if (!twitchRedeemAccessToken || !twitchUserId || !twitchRewardId) return;
  twitchSocket?.close();
  const ws=new WebSocket('wss://eventsub.wss.twitch.tv/ws'); twitchSocket=ws;
  ws.on('message',async raw=>{
    let m; try { m=JSON.parse(raw.toString()); } catch { return; }
    const type=m.metadata?.message_type;
    if (type==='session_welcome'){
      console.log('Twitch EventSub websocket connected');
      const r=await fetch('https://api.twitch.tv/helix/eventsub/subscriptions',{method:'POST',headers:{'Client-Id':TWITCH_REDEEM_CLIENT_ID,Authorization:'Bearer '+twitchRedeemAccessToken,'Content-Type':'application/json'},body:JSON.stringify({type:'channel.channel_points_custom_reward_redemption.add',version:'1',condition:{broadcaster_user_id:twitchUserId,reward_id:twitchRewardId},transport:{method:'websocket',session_id:m.payload.session.id}})});
      if (!r.ok) console.error('Twitch EventSub subscription failed:',r.status,(await r.text()).slice(0,300));
      else console.log('Twitch reward subscription active');
    } else if (type==='notification' && m.payload?.subscription?.type==='channel.channel_points_custom_reward_redemption.add'){
      const e=m.payload.event;
      console.log('Twitch reward redeemed:', e.reward?.title, 'by', e.user_name);
      if(e.reward?.id===twitchRewardId) broadcast({type:'spin',pool:'normal',source:'points',amount:3000,name:e.user_name||''});
    } else if (type==='session_reconnect'){
      const next=new WebSocket(m.payload.session.reconnect_url); twitchSocket=next;
    }
  });
  ws.on('close',()=>{if(twitchSocket===ws)setTimeout(connectTwitchEvents,5000);});
  ws.on('error',e=>console.error('Twitch EventSub:',e.message));
}

async function createTwitchPoll(quest){
  const title = ('Получится выполнить квест? ' + quest.text).slice(0, 60);
  const response = await fetch('https://api.twitch.tv/helix/polls', {
    method:'POST',
    headers:{ 'Client-Id':TWITCH_CLIENT_ID, Authorization:'Bearer ' + twitchAccessToken, 'Content-Type':'application/json' },
    body:JSON.stringify({ broadcaster_id:twitchUserId, title,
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
      if (TWITCH_CLIENT_ID && twitchAccessToken && twitchUserId) createTwitchPoll(m).catch(err => console.error('Twitch poll failed:', err.message));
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

server.listen(PORT, '0.0.0.0', () => {
  console.log('ready on', PORT);
  console.log('Twitch reward config:', { clientId:!!TWITCH_REDEEM_CLIENT_ID, clientSecret:!!TWITCH_REDEEM_CLIENT_SECRET, accessToken:!!twitchRedeemAccessToken, broadcasterId:!!twitchUserId, rewardId:!!twitchRewardId });
  if (twitchRedeemAccessToken && twitchUserId && twitchRewardId) connectTwitchEvents().catch(err => console.error('Twitch startup failed:', err.message));
});