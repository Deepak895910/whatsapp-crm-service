import { createClient } from '@supabase/supabase-js';
import { initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys';
import { randomUUID } from 'node:crypto';
const encode = value => JSON.parse(JSON.stringify(value,BufferJSON.replacer));
const decode = value => JSON.parse(JSON.stringify(value),BufferJSON.reviver);
export function createStore(config) {
  const session=config.session || 'legacy';
  if (!/^[a-zA-Z0-9_-]{1,50}$/.test(session)) throw Error('Invalid WA_SESSION_ID');
  const prefix=session==='legacy'?'':`crm:${session}:`;
  const owner=randomUUID();
  const db=createClient(config.url,config.key,{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:(url,options={})=>fetch(url,{...options,signal:options.signal?AbortSignal.any([options.signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000)})}});
  let tail=Promise.resolve();
  async function rpc(name,args) {
    const {data,error}=await db.rpc(name,{p_session:session,p_owner:owner,...args});
    if(error) throw Error(`${name}: ${error.message}`);
    return data;
  }
  function write(rows,remove=[]) {
    // Snapshot inputs before enqueueing, and continue the queue after a failure.
    const payload=rows.map(([id,v])=>({id:prefix+id,data:encode(v)}));
    const ids=remove.map(id=>prefix+id);
    const job=tail.then(()=>rpc('wa_crm_write',{p_rows:payload,p_remove:ids}));
    tail=job.catch(()=>{});
    return job;
  }
  async function read(ids) {
    await tail;
    const map=new Map();
    for(let i=0;i<ids.length;i+=100) {
      const {data,error}=await db.from('whatsapp_auth').select('id,data').in('id',ids.slice(i,i+100).map(id=>prefix+id));
      if(error) throw Error(`Auth read: ${error.message}`);
      for(const row of data || []) map.set(row.id.slice(prefix.length),decode(row.data));
    }
    return map;
  }
  async function* listIds(type) {
    await tail;
    const start=prefix+type+'-';
    // LIKE wildcards are escaped for session names with underscores.
    const pattern=start.replace(/[\\_%]/g,'\\$&')+'%';
    for(let offset=0;;offset+=500) {
      const {data,error}=await db.from('whatsapp_auth').select('id').like('id',pattern).order('id').range(offset,offset+499);
      if(error) throw Error(`Auth list: ${error.message}`);
      for(const row of data||[]) if(row.id.startsWith(start)) yield row.id.slice(start.length);
      if(!data || data.length<500) break;
    }
  }
  async function loadAuth() {
    const saved=(await read(['creds'])).get('creds');
    const creds=saved ?? initAuthCreds();
    const keys={
      async get(type,ids) {
        const rows=await read(ids.map(id=>`${type}-${id}`));
        const result=Object.create(null);
        for(const id of ids) {
          let value=rows.get(`${type}-${id}`);
          if(value!=null && type==='app-state-sync-key') value=proto.Message.AppStateSyncKeyData.create(value);
          if(value!=null) result[id]=value;
        }
        return result;
      },
      async set(data) {
        const rows=[],remove=[];
        for(const [type,entries] of Object.entries(data)) for(const [id,value] of Object.entries(entries||{})) {
          const key=`${type}-${id}`;
          if(value==null) remove.push(key); else rows.push([key,value]);
        }
        if(rows.length||remove.length) await write(rows,remove);
      },
      listIds
    };
    // Never clear keys automatically or create a new identity after a DB error.
    return {state:{creds,keys},saveCreds:()=>write([['creds',creds]])};
  }
  async function saveMessage(keys,message) {
    const expires_at=new Date(Date.now()+24*60*60*1000).toISOString();
    const rows=[...new Set(keys)].map(message_key=>({session_id:session,message_key,data:encode(message),expires_at}));
    if(!rows.length) return;
    const {error}=await db.from('wa_crm_retry_messages').upsert(rows,{onConflict:'session_id,message_key'});
    if(error) throw Error(`Retry store: ${error.message}`);
  }
  async function getMessage(key) {
    const {data,error}=await db.from('wa_crm_retry_messages').select('data').eq('session_id',session).eq('message_key',key).gt('expires_at',new Date().toISOString()).maybeSingle();
    if(error) throw Error(`Retry read: ${error.message}`);
    return data?decode(data.data):undefined;
  }
  async function pruneMessages() {
    const {error}=await db.from('wa_crm_retry_messages').delete().eq('session_id',session).lt('expires_at',new Date().toISOString());
    if(error) throw Error(`Retry cleanup: ${error.message}`);
  }
  return {claim:()=>rpc('wa_crm_claim',{}),release:()=>rpc('wa_crm_release',{}),loadAuth,flush:()=>tail,saveMessage,getMessage,pruneMessages};
}
