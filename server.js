import http from 'node:http';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { WebSocket, WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.TOKEN || 'change-me';
const TWITCH_PREDICTION_WINDOW = Math.max(60, Math.min(1800, Number(process.env.TWITCH_PREDICTION_WINDOW || 1800)));
const TWITCH_REDEEM_CLIENT_ID = process.env.TWITCH_REDEEM_CLIENT_ID || '';
const TWITCH_REDEEM_CLIENT_SECRET = process.env.TWITCH_REDEEM_CLIENT_SECRET || '';
const DA_CLIENT_ID = process.env.DA_CLIENT_ID || '';
const DA_CLIENT_SECRET = process.env.DA_CLIENT_SECRET || '';
const DA_REDIRECT_URI = process.env.DA_REDIRECT_URI || 'https://ny-roulette.onrender.com/donationalerts/callback';
const TWITCH_REWARD_TITLE = process.env.TWITCH_REWARD_TITLE || 'Квест — 3000 баллов';
const TWITCH_REDIRECT_URI = process.env.TWITCH_REDIRECT_URI || 'https://ny-roulette.onrender.com/twitch/callback';
let twitchRedeemAccessToken = process.env.TWITCH_REDEEM_ACCESS_TOKEN || '';
let twitchRedeemRefreshToken = process.env.TWITCH_REDEEM_REFRESH_TOKEN || '';
let twitchUserId = process.env.TWITCH_BROADCASTER_ID || '';
let twitchRewardId = process.env.TWITCH_REWARD_ID || '';
let twitchSocket = null;
let daAccessToken = process.env.DA_ACCESS_TOKEN || '';
let daRefreshToken = process.env.DA_REFRESH_TOKEN || '';
let daUserId = process.env.DA_USER_ID || '';
let daSocketToken = '';
let daSocket = null;
let daReconnectTimer = null;
let daConnecting = false;
const seenDonations = new Set();
const FILES = { '/': 'index.html', '/index.html': 'index.html', '/control': 'control.html' };
function signOAuthState(provider){
  const payload=provider+'.'+Date.now()+'.'+crypto.randomBytes(16).toString('hex');
  const signature=crypto.createHmac('sha256',TOKEN).update(payload).digest('hex');
  return payload+'.'+signature;
}
function verifyOAuthState(state,provider){
  if (typeof state!=='string') return false;
  const parts=state.split('.');
  if (parts.length!==4 || parts[0]!==provider || !/^[0-9]+$/.test(parts[1])) return false;
  const timestamp=Number(parts[1]);
  if (!Number.isSafeInteger(timestamp) || Date.now()-timestamp>10*60*1000 || timestamp>Date.now()+30000) return false;
  const payload=parts.slice(0,3).join('.');
  const expected=crypto.createHmac('sha256',TOKEN).update(payload).digest();
  let actual; try { actual=Buffer.from(parts[3],'hex'); } catch { return false; }
  return actual.length===expected.length && crypto.timingSafeEqual(actual,expected);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }

  if (url.pathname === '/twitch/connect') {
    console.log('Twitch OAuth connect requested; client configured:', !!TWITCH_REDEEM_CLIENT_ID, 'secret configured:', !!TWITCH_REDEEM_CLIENT_SECRET);
    if (!TWITCH_REDEEM_CLIENT_ID || !TWITCH_REDEEM_CLIENT_SECRET) { res.writeHead(503); return res.end('Add TWITCH_REDEEM_CLIENT_ID and TWITCH_REDEEM_CLIENT_SECRET in Render Environment first.'); }
    const state=signOAuthState('twitch');
    const auth = new URL('https://id.twitch.tv/oauth2/authorize');
    auth.search = new URLSearchParams({ client_id:TWITCH_REDEEM_CLIENT_ID, redirect_uri:TWITCH_REDIRECT_URI, response_type:'code', scope:'channel:read:redemptions channel:manage:predictions', force_verify:'true', state });
    res.writeHead(302, { location:auth.toString() }); return res.end();
  }

  if (url.pathname === '/donationalerts/connect') {
    if (!DA_CLIENT_ID || !DA_CLIENT_SECRET) { res.writeHead(503); return res.end('Set DA_CLIENT_ID and DA_CLIENT_SECRET in Render Environment.'); }
    const auth=new URL('https://www.donationalerts.com/oauth/authorize');
    auth.search=new URLSearchParams({client_id:DA_CLIENT_ID,redirect_uri:DA_REDIRECT_URI,response_type:'code',scope:'oauth-user-show oauth-donation-subscribe',state:signOAuthState('donationalerts')});
    res.writeHead(302,{location:auth.toString(),'cache-control':'no-store'}); return res.end();
  }

  if (url.pathname === '/donationalerts/callback') {
    const code=url.searchParams.get('code');
    const state=url.searchParams.get('state');
    if (!code || !verifyOAuthState(state,'donationalerts')) { res.writeHead(400,{'cache-control':'no-store'}); return res.end('Authorization failed or expired. Start again at /donationalerts/connect.'); }
    const tokenRes=await fetch('https://www.donationalerts.com/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','accept':'application/json'},body:new URLSearchParams({grant_type:'authorization_code',client_id:DA_CLIENT_ID,client_secret:DA_CLIENT_SECRET,redirect_uri:DA_REDIRECT_URI,code})});
    const tokenData=await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) { res.writeHead(502,{'cache-control':'no-store'}); return res.end('DonationAlerts token exchange failed; check Render Logs.'); }
    daAccessToken=tokenData.access_token; daRefreshToken=tokenData.refresh_token||'';
    const meRes=await fetch('https://www.donationalerts.com/api/v1/user/oauth',{headers:{Authorization:'Bearer '+daAccessToken,Accept:'application/json'}});
    const me=await meRes.json(); daUserId=String(me.data?.id||''); daSocketToken=String(me.data?.socket_connection_token||'');
    if (!daSocketToken) { res.writeHead(502,{'cache-control':'no-store'}); return res.end('DonationAlerts profile did not include the Centrifugo connection token.'); }
    if (!daUserId) { res.writeHead(502,{'cache-control':'no-store'}); return res.end('DonationAlerts did not return user ID; check OAuth scopes and logs.'); }
    connectDonationAlerts().catch(err=>console.error('DonationAlerts connect failed:',err.message));
    res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
    return res.end('<h2>DonationAlerts authorized</h2><p>Copy these values to Render Environment. Keep this page private and never share them.</p><pre>DA_ACCESS_TOKEN='+daAccessToken+'\nDA_REFRESH_TOKEN='+daRefreshToken+'\nDA_USER_ID='+daUserId+'</pre>');
  }

  if (url.pathname === '/twitch/callback') {
    const code = url.searchParams.get('code');
    const state=url.searchParams.get('state');
    if (!code || !verifyOAuthState(state,'twitch')) { res.writeHead(400,{'cache-control':'no-store'}); return res.end('Twitch authorization failed or expired. Start again at /twitch/connect.'); }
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
    const wasOpen=entry.done===null;
    entry.done = done;
    broadcast({ type:'mark', id:entry.id, done, text:entry.text, who:entry.who, amountLabel:entry.amountLabel, pool:entry.pool, source:entry.source, penalty:entry.penalty });
    if (wasOpen && predictions.has(entry.id)) resolveTwitchPrediction(entry.id,done).catch(err=>console.error('Twitch prediction resolve failed:',err.message));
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
const predictions = new Map();
let activePredictionQuestId = null;
let predictionCreatePending = false;

setInterval(() => {
  const now = Date.now();
  for (const entry of entries.values()){
    if (entry.done === null && entry.deadline && entry.deadline <= now){
      entry.done = false;
      broadcast({ type:'mark', id:entry.id, done:false, timeout:true, penalty:entry.penalty });
      if (predictions.has(entry.id)) resolveTwitchPrediction(entry.id, false).catch(err => console.error('Twitch prediction timeout resolve failed:', err.message));
    }
  }
}, 500).unref();

async function refreshTwitchRedeemToken(){
  if (!twitchRedeemRefreshToken) throw new Error('TWITCH_REDEEM_REFRESH_TOKEN is missing');
  const response=await fetch('https://id.twitch.tv/oauth2/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:TWITCH_REDEEM_CLIENT_ID,client_secret:TWITCH_REDEEM_CLIENT_SECRET,grant_type:'refresh_token',refresh_token:twitchRedeemRefreshToken})});
  const data=await response.json();
  if (!response.ok || !data.access_token) throw new Error('Twitch token refresh failed: HTTP '+response.status);
  twitchRedeemAccessToken=data.access_token;
  twitchRedeemRefreshToken=data.refresh_token||twitchRedeemRefreshToken;
  console.log('Twitch access token refreshed; update rotated tokens in Render Environment');
}

async function connectTwitchEvents(){
  if (!twitchRedeemAccessToken || !twitchUserId || !twitchRewardId) return;
  const validate=await fetch('https://id.twitch.tv/oauth2/validate',{headers:{Authorization:'OAuth '+twitchRedeemAccessToken}});
  if (!validate.ok) await refreshTwitchRedeemToken();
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

function triggerDonation(donation, source){
  const id=String(donation?.id||'');
  if (!id || seenDonations.has(source+':'+id)) return;
  seenDonations.add(source+':'+id);
  if (seenDonations.size>5000) seenDonations.delete(seenDonations.values().next().value);
  const currency=String(donation.currency||'').toUpperCase();
  const amount=Number(donation.amount||0);
  if (currency!=='RUB' || !Number.isFinite(amount) || amount<100) return;
  broadcast({type:'spin',id:'d'+source+id,pool:amount>=1000?'hard':'normal',source:'donate',amount,name:String(donation.username||donation.name||'')});
  console.log(source+' donation triggered roulette:',id,currency,amount);
}

async function refreshDonationAlertsToken(){
  if (!daRefreshToken) throw new Error('DA_REFRESH_TOKEN is missing');
  const response=await fetch('https://www.donationalerts.com/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','accept':'application/json'},body:new URLSearchParams({grant_type:'refresh_token',refresh_token:daRefreshToken,client_id:DA_CLIENT_ID,client_secret:DA_CLIENT_SECRET})});
  const data=await response.json();
  if (!response.ok || !data.access_token) throw new Error('DonationAlerts token refresh failed: HTTP '+response.status);
  daAccessToken=data.access_token; daRefreshToken=data.refresh_token||daRefreshToken;
  console.log('DonationAlerts token refreshed; update rotated tokens in Render Environment');
}

async function connectDonationAlerts(){
  if (!daAccessToken || !daUserId) { console.log('DonationAlerts listener not configured'); return; }
  if (daConnecting) return;
  daConnecting=true;
  if (daReconnectTimer) { clearTimeout(daReconnectTimer); daReconnectTimer=null; }
  daSocket?.close();
  let profileRes;
  try {
    profileRes=await fetch('https://www.donationalerts.com/api/v1/user/oauth',{headers:{Authorization:'Bearer '+daAccessToken,Accept:'application/json'}});
    if (profileRes.status===401 && daRefreshToken) { await refreshDonationAlertsToken(); profileRes=await fetch('https://www.donationalerts.com/api/v1/user/oauth',{headers:{Authorization:'Bearer '+daAccessToken,Accept:'application/json'}}); }
    const profile=await profileRes.json();
    if (!profileRes.ok || !profile.data?.socket_connection_token) throw new Error('DonationAlerts profile/token request failed: HTTP '+profileRes.status);
    daSocketToken=profile.data.socket_connection_token;
    daUserId=String(profile.data.id||daUserId);
  } catch (err) {
    daConnecting=false;
    daReconnectTimer=setTimeout(()=>connectDonationAlerts().catch(e=>console.error('DonationAlerts reconnect failed:',e.message)),10000);
    throw err;
  }
  const ws=new WebSocket('wss://centrifugo.donationalerts.com/connection/websocket'); daSocket=ws;
  let nextId=1;
  let subscribeRequestId=null;
  let expectedChannel='';
  ws.on('open',()=>ws.send(JSON.stringify({params:{token:daSocketToken},id:nextId++})));
  ws.on('message',async raw=>{
    let message; try { message=JSON.parse(raw.toString()); } catch { return; }
    if (message.error) { console.error('DonationAlerts Centrifugo error:',message.error.code,message.error.message); ws.close(); return; }
    if (message.id===1 && message.result?.client){
      const clientId=message.result.client;
      try {
        const r=await fetch('https://www.donationalerts.com/api/v1/centrifuge/subscribe',{method:'POST',headers:{Authorization:'Bearer '+daAccessToken,'content-type':'application/json',Accept:'application/json'},body:JSON.stringify({channels:['$alerts:donation_'+daUserId],client:clientId})});
        const d=await r.json();
        if (!r.ok || !d.channels?.[0]?.token) throw new Error('HTTP '+r.status+' '+JSON.stringify(d).slice(0,240));
        expectedChannel=d.channels[0].channel;
        subscribeRequestId=nextId++;
        ws.send(JSON.stringify({params:{channel:expectedChannel,token:d.channels[0].token},method:1,id:subscribeRequestId}));
        daConnecting=false;
        console.log('DonationAlerts subscription request sent for channel:',expectedChannel);
      } catch(err) { console.error('DonationAlerts subscribe failed:',err.message); ws.close(); }
      return;
    }
    if (message.id===subscribeRequestId) {
      if (message.error) console.error('DonationAlerts channel subscribe rejected:',message.error.code,message.error.message);
      else console.log('DonationAlerts subscribe command acknowledged');
    }
    if (message.result?.type===1 && message.result?.channel===expectedChannel) {
      console.log('DonationAlerts channel confirmed:',expectedChannel);
      return;
    }
    const publication=message.push?.pub || message.result?.pub || (message.result?.channel && message.result?.data ? message.result : null);
    if (publication?.channel===expectedChannel){
      function findDonation(value,depth=0){
        if (!value || typeof value!=='object' || depth>6) return null;
        if (value.id!=null && value.amount!=null && value.currency!=null) return value;
        for (const child of Object.values(value)) {
          const found=findDonation(child,depth+1);
          if (found) return found;
        }
        return null;
      }
      const payload=publication.data;
      if (payload?.info) return;
      const donation=findDonation(payload);
      if (donation) {
        console.log('DonationAlerts event received:',{id:donation.id,amount:donation.amount,currency:donation.currency});
        triggerDonation(donation,'donationalerts');
      } else {
        console.log('DonationAlerts unknown publication:',{reason:payload?.reason||payload?.data?.reason,keys:Object.keys(payload||{})});
      }
    }
  });
  ws.on('close',()=>{
    daConnecting=false;
    if (daSocket===ws){ daSocket=null; daReconnectTimer=setTimeout(()=>connectDonationAlerts().catch(err=>console.error('DonationAlerts reconnect failed:',err.message)),5000); }
  });
  ws.on('error',err=>console.error('DonationAlerts websocket error:',err.message));
}

async function createTwitchPrediction(quest){
  if (!quest?.id || !quest.text) return;
  if (activePredictionQuestId || predictionCreatePending) {
    console.log('Twitch prediction skipped: another prediction is already active or starting');
    return;
  }
  predictionCreatePending=true;
  try {
    const title = ('Выполню квест: ' + quest.text).slice(0, 45);
    const response = await fetch('https://api.twitch.tv/helix/predictions', {
      method:'POST',
      headers:{ 'Client-Id':TWITCH_REDEEM_CLIENT_ID, Authorization:'Bearer ' + twitchRedeemAccessToken, 'Content-Type':'application/json' },
      body:JSON.stringify({ broadcaster_id:twitchUserId, title,
        outcomes:[{title:'Выполню'},{title:'Не выполню'}], prediction_window:TWITCH_PREDICTION_WINDOW })
    });
    const data = await response.json();
    if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + JSON.stringify(data).slice(0,300));
    const prediction=data.data?.[0];
    if (!prediction?.id || prediction.outcomes?.length !== 2) throw new Error('Twitch returned an invalid prediction response');
    predictions.set(quest.id,{ id:prediction.id, yes:prediction.outcomes[0].id, no:prediction.outcomes[1].id });
    activePredictionQuestId=quest.id;
    console.log('Twitch prediction active for quest:', quest.id);
    const entry=entries.get(quest.id);
    if (entry && entry.done!==null) await resolveTwitchPrediction(quest.id,entry.done);
  } finally {
    predictionCreatePending=false;
  }
}

async function resolveTwitchPrediction(questId, done){
  const prediction=predictions.get(questId);
  if (!prediction) return;
  const response=await fetch('https://api.twitch.tv/helix/predictions',{method:'PATCH',headers:{'Client-Id':TWITCH_REDEEM_CLIENT_ID,Authorization:'Bearer '+twitchRedeemAccessToken,'Content-Type':'application/json'},body:JSON.stringify({broadcaster_id:twitchUserId,id:prediction.id,status:'RESOLVED',winning_outcome_id:done?prediction.yes:prediction.no})});
  const data=await response.json();
  if (!response.ok) throw new Error('HTTP '+response.status+' '+JSON.stringify(data).slice(0,300));
  predictions.delete(questId);
  if (activePredictionQuestId===questId) activePredictionQuestId=null;
  console.log('Twitch prediction resolved for quest:', questId, done?'done':'failed');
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
      if (TWITCH_REDEEM_CLIENT_ID && twitchRedeemAccessToken && twitchUserId && !m.timed) createTwitchPrediction(m).catch(err => console.error('Twitch prediction create failed:', err.message));
    } else if (m.type === 'mark'){
      if (entries.has(m.id)) {
        const entry=entries.get(m.id);
        const wasOpen=entry.done===null;
        entry.done=!!m.done;
        if (wasOpen && predictions.has(m.id)) resolveTwitchPrediction(m.id,!!m.done).catch(err => console.error('Twitch prediction resolve failed:',err.message));
      }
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
  console.log('Twitch config:', { clientId:!!TWITCH_REDEEM_CLIENT_ID, clientSecret:!!TWITCH_REDEEM_CLIENT_SECRET, accessToken:!!twitchRedeemAccessToken, broadcasterId:!!twitchUserId, rewardId:!!twitchRewardId });
  console.log('DonationAlerts config:', { clientId:!!DA_CLIENT_ID, clientSecret:!!DA_CLIENT_SECRET, accessToken:!!daAccessToken, userId:!!daUserId });
  if (twitchRedeemAccessToken && twitchUserId && twitchRewardId) connectTwitchEvents().catch(err => console.error('Twitch startup failed:', err.message));
  if (daAccessToken && daUserId) connectDonationAlerts().catch(err => console.error('DonationAlerts startup failed:',err.message));
});