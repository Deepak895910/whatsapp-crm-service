import 'dotenv/config';
import express from 'express';
import qrcode from 'qrcode';
import pino from 'pino';
import makeWASocket, { Browsers } from '@whiskeysockets/baileys';
import { createStore } from './supabaseAuth.js';
import { equalSecret, parseMessage, disconnectAction, retryDelay } from './helpers.js';
import { createHash } from 'node:crypto';

const env=process.env;
const url=env.SUPABASE_URL;
const key=env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_KEY || env.SUPABASE_SECRET_KEY;
const secret=env.WA_SECRET;
const adminUser=env.AUTH_USER;
const adminPass=env.AUTH_PASSWORD;
if(!url||!key||!secret||secret.length<24||!adminUser||!adminPass||adminPass.length<16) {
  throw Error('Configure SUPABASE_URL, server-only Supabase key, WA_SECRET (24+ chars), AUTH_USER and AUTH_PASSWORD (16+ chars)');
}
const origins=new Set((env.CORS_ORIGINS||'').split(',').map(s=>s.trim()).filter(Boolean));
const legacyQuery=env.ALLOW_LEGACY_QUERY_SECRET==='true';
const store=createStore({url,key,session:env.WA_SESSION_ID||'legacy'});
const logger=pino({level:env.LOG_LEVEL||'warn',redact:{paths:['qr','creds','auth','key','message','node'],remove:true}});
const app=express();
app.disable('x-powered-by');
app.use((req,res,next)=>{
  res.set('Cache-Control','no-store');
  res.set('X-Content-Type-Options','nosniff');
  res.set('Referrer-Policy','no-referrer');
  res.set('X-Frame-Options','DENY');
  const origin=req.get('origin');
  if(origin && origins.has(origin)) {
    res.set('Access-Control-Allow-Origin',origin);
    res.vary('Origin');
    res.set('Access-Control-Allow-Methods','GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers','Content-Type, Authorization, X-API-Key, X-Request-ID');
  }
  if(req.method==='OPTIONS') return res.sendStatus(origin&&origins.has(origin)?204:403);
  next();
});
function admin(req,res,next) {
  const header=req.get('authorization')||'';
  let user='',pass='';
  if(header.startsWith('Basic ')) {
    const raw=Buffer.from(header.slice(6),'base64').toString();
    const i=raw.indexOf(':');
    if(i>=0) {user=raw.slice(0,i);pass=raw.slice(i+1);}
  }
  if(equalSecret(user,adminUser)&&equalSecret(pass,adminPass)) return next();
  res.set('WWW-Authenticate','Basic realm="Library CRM"');
  return res.status(401).send('Administrator login required');
}
function apiAuth(req,res,next) {
  const header=req.get('authorization')||'';
  const provided=header.startsWith('Bearer ')?header.slice(7):req.get('x-api-key')||(legacyQuery?req.query.secret:undefined);
  if(!equalSecret(provided,secret)) return res.status(401).json({error:'Unauthorized'});
  next();
}
const json=express.json({limit:'22mb'});
const form=express.urlencoded({limit:'22mb',extended:false});
let sock=null, connected=false, qr=null, phase='starting', lastCode=null;
let stopping=false, ownsLease=false, leaseDeadline=0, heartbeat=null, timer=null, starting=false, attempt=0;
let runningSends=0;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const safeLog=(label,err)=>console.error(label,err?.name||'Error',String(err?.message||'').replace(/[\r\n]/g,' ').replace(/\b\d{8,}\b/g,'[redacted]').slice(0,180));
const isReady=()=>connected && ownsLease && Date.now()<leaseDeadline && !!sock && !stopping;
const cache=new Map();
const MAX_CACHE=512, TTL=24*60*60*1000;
const messageKeys=k=>k?.id&&k?.remoteJid?[...new Set([k.remoteJid,k.remoteJidAlt].filter(Boolean))].map(j=>`${j}:${k.id}:${k.fromMe?'me':'them'}`):[];
function remember(msg) {
  if(!msg?.message) return;
  for(const key of messageKeys(msg.key)) {
    cache.delete(key);cache.set(key,{data:msg.message,expires:Date.now()+TTL});
  }
  while(cache.size>MAX_CACHE) cache.delete(cache.keys().next().value);
}
async function persistSent(msg) {
  if(!msg?.key?.fromMe||!msg.message) return;
  remember(msg);
  await store.saveMessage(messageKeys(msg.key),msg.message);
}
async function getMessage(k) {
  for(const key of messageKeys(k)) {
    const item=cache.get(key);
    if(item&&item.expires>Date.now()) return item.data;
    if(item) cache.delete(key);
    if(k.fromMe) {
      const found=await store.getMessage(key);
      if(found) return found;
    }
  }
  return undefined;
}
function schedule(ms) {
  if(stopping||timer) return;
  timer=setTimeout(()=>{timer=null;void start();},ms);
}
async function destroySocket(s) {
  if(!s) return;
  try { await s.destroy(); } catch(err) { safeLog('Socket cleanup',err); try {s.end(new Error('CRM stopping'));}catch{} }
}
async function stopSocket(s=sock) {
  if(s!==sock) return;
  sock=null;connected=false;qr=null;
  await destroySocket(s);
  await store.flush();
}
let recovering=false;
async function loseLease(err) {
  if(recovering||stopping) return;
  recovering=true;
  ownsLease=false;connected=false;phase='lease-lost';
  clearInterval(heartbeat);heartbeat=null;
  safeLog('Database lease lost; socket stopped',err);
  await stopSocket();
  try { await store.release(); } catch(e) { safeLog('Lease release',e); }
  recovering=false;
  schedule(15000);
}
let renewing=false;
async function renew() {
  if(renewing||stopping||!ownsLease) return;
  renewing=true;
  try {
    if(Date.now()>=leaseDeadline) throw Error('Lease deadline expired');
    const start=Date.now();
    if(!await store.claim()) throw Error('Another CRM owns this session');
    if(stopping||!ownsLease) return;
    leaseDeadline=start+40000;
  } catch(e) {await loseLease(e);} finally {renewing=false;}
}
async function releaseLease() {
  clearInterval(heartbeat);heartbeat=null;
  ownsLease=false;leaseDeadline=0;
  try {await store.release();}catch(e){safeLog('Lease release',e);}
}
async function start() {
  if(stopping||starting||sock||recovering) return;
  starting=true;
  try {
    if(!ownsLease) {
      phase='waiting-for-lease';
      const start=Date.now();
      if(!await store.claim()) { schedule(10000);return; }
      ownsLease=true;leaseDeadline=start+40000;
      if(stopping){await releaseLease();return;}
      heartbeat=setInterval(()=>void renew(),10000);
    }
    phase='connecting';
    const {state,saveCreds}=await store.loadAuth();
    if(stopping||!ownsLease) return;
    if(Date.now()>=leaseDeadline){await loseLease(Error('Lease expired during startup'));return;}
    // Use the installed protocol package's version (no stale hardcoded browser revision).
    const s=makeWASocket({
      autoConnect:false,reconnect:false,
      auth:state,
      browser:Browsers.macOS('Chrome'),logger,
      markOnlineOnConnect:false,syncFullHistory:false,
      shouldIgnoreJid:jid=>typeof jid==='string'&&jid.endsWith('@broadcast'),
      getMessage,maxMsgRetryCount:5,recentMessageCache:{maxMessages:512,ttlMs:TTL},
      connectTimeoutMs:60000,defaultQueryTimeoutMs:60000,keepAliveIntervalMs:30000
    });
    sock=s;
    s.ev.on('creds.update',()=>{
      if(s!==sock||!ownsLease) return;
      void saveCreds().catch(e=>void loseLease(e));
    });
    s.ev.on('messages.upsert',({messages=[]})=>{for(const m of messages) remember(m);});
    s.ev.on('connection.update',update=>{
      if(s!==sock||stopping) return;
      if(update.qr){qr=update.qr;connected=false;phase='qr-required';}
      if(update.connection==='open') {
        qr=null;attempt=0;lastCode=null;
        // Do not accept messages until the initial credential save succeeds.
        void saveCreds().then(()=>{if(s===sock&&ownsLease&&Date.now()<leaseDeadline&&!stopping){connected=true;phase='connected';console.log('WhatsApp connected; credentials saved');}}).catch(e=>void loseLease(e));
      }
      if(update.connection==='close') {
        connected=false;
        const code=update.lastDisconnect?.error?.output?.statusCode;
        lastCode=code??null;
        phase=disconnectAction(code)==='stop'?(code===440?'session-conflict':code===401?'logged-out':'manual-review'):'reconnecting';
        console.log('WhatsApp connection closed:',code??'unknown');
        void (async()=>{
          await stopSocket(s);
          if(stopping||recovering) return;
          if(disconnectAction(code)==='stop') {
            phase=code===440?'session-conflict':code===401?'logged-out':'manual-review';
            await releaseLease();
          } else {
            phase='reconnecting';schedule(code===515?1000:retryDelay(attempt++));
          }
        })().catch(e=>void loseLease(e));
      }
    });
    await s.connect();
  } catch(e) {
    safeLog('WhatsApp startup failed',e);
    // A close event may already have performed cleanup and chosen whether to retry.
    if(sock){await stopSocket();phase='reconnecting';schedule(retryDelay(attempt++));}
    else if(!['session-conflict','logged-out','manual-review','lease-lost','reconnecting'].includes(phase)) {
      phase='startup-error';schedule(retryDelay(attempt++));
    }
  } finally {starting=false;}
}
// Limit parallel sends; no blind re-send after an ambiguous WhatsApp failure.
let sendTail=Promise.resolve();
const dedupe=new Map();
const dedupeTtl=10*60*1000;
function sendOnce(id,requestFingerprint,task) {
  const now=Date.now();
  for(const [k,v] of dedupe) if(!v.pending&&v.until<=now) dedupe.delete(k);
  if(id&&dedupe.has(id)) {
    const old=dedupe.get(id);
    if(old.fingerprint!==requestFingerprint) return Promise.resolve({code:409,body:{error:'Request ID reused with different data'}});
    return old.promise;
  }
  if(runningSends>=20 || (id&&dedupe.size>=1000)) return Promise.resolve({code:429,body:{error:'CRM busy; try later'}});
  runningSends++;
  const job=sendTail.then(task);
  sendTail=job.catch(()=>{});
  const entry={pending:true,until:now+dedupeTtl,fingerprint:requestFingerprint,promise:job};
  if(id)dedupe.set(id,entry);
  void job.then(result=>{entry.pending=false;entry.until=Date.now()+dedupeTtl;if(id&&[400,404,503].includes(result.code))dedupe.delete(id);},()=>{entry.pending=false;entry.until=Date.now()+dedupeTtl;}).finally(()=>runningSends--);
  return job;
}
async function handleSend(req,res) {
  let parsed;
  try{parsed=parseMessage(req.body||{});}catch(e){return res.status(400).json({error:e.message});}
  const id=req.get('x-request-id')||req.body.requestId;
  if(id!==undefined&&(typeof id!=='string'||!/^[\w.:-]{1,128}$/.test(id)))return res.status(400).json({error:'Invalid request ID'});
  const fingerprint=createHash('sha256').update(JSON.stringify({phone:parsed.phone,content:parsed.content})).digest('hex');
  try {
    const result=await sendOnce(id,fingerprint,async()=>{
      if(!isReady())return {code:503,body:{error:'WhatsApp is not connected yet',phase}};
      const s=sock;
      try {
        const found=await s.onWhatsApp(parsed.phone);
        const registered=found?.find(r=>r.exists&&typeof r.jid==='string');
        if(!registered)return {code:404,body:{error:'Number not registered on WhatsApp'}};
        if(!isReady()||s!==sock)return {code:503,body:{error:'WhatsApp connection changed'}};
        // Prefer the LID mapping when the library already knows it; never invent a LID.
        const lid=await s.signalRepository?.lidMapping?.getLIDForPN(registered.jid);
        const jid=typeof lid==='string'&&lid.endsWith('@lid')?lid:registered.jid;
        if(!isReady()||s!==sock)return {code:503,body:{error:'WhatsApp connection changed'}};
        const sent=await s.sendMessage(jid,parsed.content);
        if(!sent?.key?.id) throw Error('Message acknowledgement unavailable');
        // A retry-store failure after acceptance must not tell callers to blindly send again.
        try{await persistSent(sent);}catch(e){safeLog('Retry persistence failed after send',e);}
        return {code:200,body:{success:true,message:'Sent successfully',messageId:sent.key.id,deliveryStatus:'submitted'}};
      } catch(e) {
        safeLog('Failed to send message',e);
        console.error('Send error code:',e?.data??e?.output?.statusCode??'unknown');
        return {code:502,body:{error:'WhatsApp send failed',detail:e?.message==='bad-request'?'bad-request':'upstream-error',deliveryStatus:'unknown'}};
      }
    });
    return res.status(result.code).json(result.body);
  }catch(e){safeLog('Send handler',e);return res.status(500).json({error:'CRM request failed'});}
}
app.get('/',(req,res)=>res.json({status:'online',whatsappConnected:isReady(),phase,lastDisconnectCode:lastCode,timestamp:new Date().toISOString()}));
app.get('/healthz',(req,res)=>res.json({status:'online'}));
app.get('/qr',admin,async(req,res)=>{
  if(isReady())return res.send('<h2>WhatsApp is already connected!</h2><a href="/test">Test message</a>');
  if(!qr)return res.send(`<h2>QR not available</h2><p>State: ${phase}</p><p>Refresh after a few seconds. For session-conflict or logged-out, check Render logs and session ownership.</p>`);
  try{const img=await qrcode.toDataURL(qr);res.send(`<h2>Scan from your own WhatsApp Linked Devices</h2><img src="${img}" alt="WhatsApp QR" width="300"><p>Keep this QR private. Refresh if expired.</p>`);}catch{res.status(500).send('QR rendering failed');}
});
app.post(['/send-message','/api/send-message'],apiAuth,json,form,handleSend);
app.get('/test',admin,(req,res)=>res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Library CRM Test</title><style>body{font:16px system-ui;max-width:540px;margin:40px auto;padding:20px}label,input,textarea,button{display:block;width:100%;box-sizing:border-box;margin:10px 0}input,textarea,button{padding:12px;font:inherit}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#eee;padding:12px}</style></head><body><h1>Library CRM Test</h1><p>Send only to your own number or an opted-in recipient.</p><p><a href="/">Status</a> · <a href="/qr">QR</a></p><form id="f"><label>Phone<input id="phone" required placeholder="+91…" autocomplete="off"></label><label>Message<textarea id="msg" required>Library CRM test message</textarea></label><button id="b">Send test message</button></form><pre id="out">Ready</pre><script>const f=document.getElementById('f'),b=document.getElementById('b'),out=document.getElementById('out');f.addEventListener('submit',async e=>{e.preventDefault();b.disabled=true;out.textContent='Submitting…';try{const r=await fetch('/test/send',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-CRM-Test':'1','X-Request-ID':crypto.randomUUID()},body:JSON.stringify({phone:document.getElementById('phone').value,message:document.getElementById('msg').value})});out.textContent=r.status+' '+await r.text()}catch{out.textContent='Network error; check recipient before retrying.'}finally{b.disabled=false}});</script></body></html>`));
app.post('/test/send',admin,(req,res,next)=>{
  if(req.get('x-crm-test')!=='1'||req.get('sec-fetch-site')==='cross-site')return res.sendStatus(403);
  next();
},json,handleSend);
app.use((err,req,res,next)=>{if(res.headersSent)return next(err);res.status(err.status===413?413:400).json({error:err.status===413?'Request too large':'Invalid request'});});
const server=app.listen(Number(env.PORT||10000),'0.0.0.0',()=>console.log('CRM HTTP server ready'));
const pruning=setInterval(()=>{if(ownsLease)void store.pruneMessages().catch(e=>safeLog('Retry cleanup',e));},60*60*1000);
void store.pruneMessages().catch(e=>safeLog('Retry cleanup',e));
void start();
async function shutdown(){
  if(stopping)return;
  stopping=true;connected=false;phase='stopping';clearTimeout(timer);clearInterval(pruning);clearInterval(heartbeat);
  server.close();
  // Give a current send and auth writes a brief chance to finish without logging out.
  await Promise.race([sendTail,sleep(5000)]);
  await stopSocket();
  await releaseLease();
  process.exit(0);
}
process.once('SIGTERM',()=>void shutdown());
process.once('SIGINT',()=>void shutdown());
