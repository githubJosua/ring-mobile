// Public wire format. Pairing keys are generated privately on the desktop.
import {capturePayload,memoryPayload,normalizeTask,limits} from './model.mjs';

const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true});
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxWire=64*1024*1024;
const fail=()=>{throw new Error('Invalid or unauthenticated RING message.');};
const isId=x=>typeof x==='string'&&uuid.test(x);
const isObject=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const requireId=x=>{if(!isId(x))fail();return x;};
const exact=(x,keys)=>{if(!isObject(x)||Object.keys(x).length!==keys.length||!keys.every(k=>Object.hasOwn(x,k)))fail();};
export function base64url(bytes){
  let text='';for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(text).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
export function unbase64url(value,max=maxWire){
  if(typeof value!=='string'||value.length>Math.ceil(max*4/3)||!/^[A-Za-z0-9_-]*$/.test(value)||value.length%4===1)fail();
  try{const bytes=Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')),s=>s.charCodeAt(0));
    if(bytes.length>max||base64url(bytes)!==value)fail();return bytes;
  }catch{fail();}
}
export function newPairing(){return {pairId:crypto.randomUUID(),key:base64url(crypto.getRandomValues(new Uint8Array(32)))};}
export function pairingToken(pair){validatePair(pair);return 'RING1.'+pair.pairId+'.'+pair.key;}
export function parsePairing(token){
  const parts=String(token).trim().split('.');if(parts.length!==3||parts[0]!=='RING1')fail();
  const pair={pairId:parts[1],key:parts[2]};validatePair(pair);return pair;
}
function validatePair(pair){if(!isObject(pair)||!isId(pair.pairId)||unbase64url(pair.key,32).length!==32)fail();}
// Persist only a non-exportable Web Crypto key, never the original token text.
// IndexedDB is origin-scoped, not a hardware-backed or cross-app boundary.
export function validateStoredPairing(pair){
  if(!isObject(pair)||!isId(pair.pairId)||!(pair.key instanceof CryptoKey)||pair.key.type!=='secret'||pair.key.extractable||pair.key.algorithm.name!=='HKDF'||pair.key.usages.length!==1||pair.key.usages[0]!=='deriveKey')fail();
  return pair;
}
export async function makeStoredPairing(token){
  const pair=parsePairing(token);
  return {pairId:pair.pairId,key:await crypto.subtle.importKey('raw',unbase64url(pair.key,32),'HKDF',false,['deriveKey'])};
}
function header(direction,pairId,deviceId,opId){
  if(!['up','ack'].includes(direction))fail();
  return {v:1,direction,pairId:requireId(pairId),deviceId:requireId(deviceId),opId:requireId(opId)};
}
export function mailboxName(direction,pairId,opId){
  if(!['up','ack'].includes(direction))fail();return `ring-${direction}-${requireId(pairId)}-${requireId(opId)}.json`;
}
export const mailboxNamePattern=/^ring-(up|ack)-([0-9a-f-]{36})-([0-9a-f-]{36})\.json$/;
async function keyFor(pair,direction,usage){
  let material;
  if(typeof pair?.key==='string'){validatePair(pair);material=await crypto.subtle.importKey('raw',unbase64url(pair.key,32),'HKDF',false,['deriveKey']);}
  else material=validateStoredPairing(pair).key;
  return crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt:encoder.encode(pair.pairId),info:encoder.encode('RING mailbox v1 '+direction)},material,{name:'AES-GCM',length:256},false,[usage]);
}
function aad(h){return encoder.encode(JSON.stringify([h.v,h.direction,h.pairId,h.deviceId,h.opId]));}
export async function seal(pair,direction,deviceId,opId,payload){
  const h=header(direction,pair.pairId,deviceId,opId), bytes=encoder.encode(JSON.stringify(payload));
  if(bytes.length>maxWire)fail();const iv=crypto.getRandomValues(new Uint8Array(12));
  const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(h),tagLength:128},await keyFor(pair,direction,'encrypt'),bytes);
  return {...h,iv:base64url(iv),ciphertext:base64url(new Uint8Array(ciphertext))};
}
export async function unseal(pair,direction,envelope){
  exact(envelope,['v','direction','pairId','deviceId','opId','iv','ciphertext']);
  const h=header(direction,pair.pairId,envelope.deviceId,envelope.opId);
  if(envelope.v!==h.v||envelope.direction!==direction||envelope.pairId!==pair.pairId)fail();
  const iv=unbase64url(envelope.iv,12);if(iv.length!==12)fail();
  try{const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:aad(h),tagLength:128},await keyFor(pair,direction,'decrypt'),unbase64url(envelope.ciphertext,maxWire+16));
    return JSON.parse(decoder.decode(bytes));
  }catch{fail();}
}

// Validate an intent, not a path or executable instruction. The receiver can
// retain it for review without interpreting context as a sharing grant.
export function validateIntent(operation,attachments=[]){
  exact(operation,['schema','op_id','sequence','device_id','scope_id','kind','entity_id','base_revision','depends_on','occurred_at','state','payload']);
  const o=operation;[o.op_id,o.device_id,o.entity_id].forEach(requireId);
  if(o.schema!==1||o.scope_id!=='personal'||o.state!=='pending'||!Number.isSafeInteger(o.sequence)||o.sequence<1||
    typeof o.occurred_at!=='string'||!Number.isFinite(Date.parse(o.occurred_at))||new Date(o.occurred_at).toISOString()!==o.occurred_at||
    (o.base_revision!==null&&(typeof o.base_revision!=='string'||!/^[0-9a-f]{64}$/.test(o.base_revision)))||
    (o.depends_on!==null&&!isId(o.depends_on))||!Array.isArray(attachments)||attachments.length>limits.files)fail();
  let payload;const p=o.payload;
  if(o.kind==='capture'){
    exact(p,['body','context','attachments']);if(!Array.isArray(p.attachments)||p.attachments.length!==attachments.length)fail();
    let total=0;const ids=new Set();
    const metadata=p.attachments.map((a,i)=>{
      exact(a,['id','name','mime','bytes']);exact(attachments[i],['id','data']);requireId(a.id);
      if(ids.has(a.id)||attachments[i].id!==a.id||typeof a.name!=='string'||!a.name||a.name.length>180||/[\\/\u0000-\u001f]/.test(a.name)||
        typeof a.mime!=='string'||a.mime.length>160||!Number.isSafeInteger(a.bytes)||a.bytes<0||a.bytes>limits.fileBytes||unbase64url(attachments[i].data,limits.fileBytes).length!==a.bytes)fail();
      ids.add(a.id);total+=a.bytes;if(total>limits.totalBytes)fail();return a;
    });payload=capturePayload(p.body,p.context,metadata);
  }else{
    if(attachments.length)fail();
    if(o.kind==='remember'){exact(p,['body','context']);payload=memoryPayload(p.body,p.context);}
    else if(['task.create','task.update'].includes(o.kind)){exact(p,['title','details','context','due','status']);payload=normalizeTask(p);}
    else if(o.kind==='task.archive'){exact(p,['title']);payload={title:normalizeTask({title:p.title}).title};}
    else fail();
  }
  if(['capture','remember','task.create'].includes(o.kind)&&(o.depends_on!==null||o.base_revision!==null))fail();
  if(['task.update','task.archive'].includes(o.kind)&&o.depends_on===null)fail();
  return {operation:{...o,payload},attachments};
}
export async function sealIntent(pair,operation,attachments=[]){
  const validated=validateIntent(operation,attachments);return seal(pair,'up',operation.device_id,operation.op_id,validated);
}
export async function openIntent(pair,envelope){
  const decoded=await unseal(pair,'up',envelope);exact(decoded,['operation','attachments']);
  const result=validateIntent(decoded.operation,decoded.attachments);
  if(result.operation.device_id!==envelope.deviceId||result.operation.op_id!==envelope.opId)fail();return result;
}
export async function intentDigest(intent){return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(JSON.stringify(intent)))));}
export async function sealReceipt(pair,operation,digest){
  if(unbase64url(digest,32).length!==32)fail();
  return seal(pair,'ack',operation.device_id,operation.op_id,{status:'accepted',digest});
}
export async function verifyReceipt(pair,operation,intent,envelope){
  if(envelope.deviceId!==operation.device_id||envelope.opId!==operation.op_id)fail();
  const receipt=await unseal(pair,'ack',envelope);exact(receipt,['status','digest']);
  if(receipt.status!=='accepted'||receipt.digest!==await intentDigest(intent))fail();return true;
}
