// Google Drive pilot: per-file OAuth, no refresh token or secret in the browser.
import {seal,unseal,base64url,mailboxName,parsePairing,validateStoredPairing,sealIntent,openIntent,intentDigest,validateIntent,verifyReceipt} from './sync-protocol.mjs';
const scope='https://www.googleapis.com/auth/drive.file';
const api='https://www.googleapis.com/drive/v3/files';
const uploadApi='https://www.googleapis.com/upload/drive/v3/files';
const folderName='RING Mailbox';
const max=90*1024*1024;
let account=null,folderId=null;
export const connected=()=>!!account&&account.expiresAt>Date.now()+30000;
export function disconnect(){account=null;folderId=null;}
export function startGoogleSignIn(clientId){
  if(!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId))throw new Error('Enter the Google OAuth web application client ID.');
  const oauth=globalThis.google?.accounts?.oauth2;
  if(!oauth)throw new Error('Google sign-in is unavailable. Connect to the internet and reopen RING.');
  return new Promise((resolve,reject)=>{
    const client=oauth.initTokenClient({client_id:clientId,scope,include_granted_scopes:false,prompt:'select_account',
      callback:response=>{
        if(response.error||!response.access_token||!oauth.hasGrantedAllScopes(response,scope)||!Number.isFinite(Number(response.expires_in)))return reject(new Error('Google authorization was denied or incomplete.'));
        account={token:response.access_token,expiresAt:Date.now()+Number(response.expires_in)*1000};folderId=null;resolve();
      },error_callback:()=>reject(new Error('Google sign-in could not open or was closed.'))});
    client.requestAccessToken();
  });
}
async function request(url,options={}){
  if(!connected())throw new Error('Connect to Google Drive again.');
  const response=await fetch(url,{...options,headers:{...options.headers,Authorization:'Bearer '+account.token},redirect:'error',cache:'no-store'});
  if(response.status===401){disconnect();throw new Error('Google session expired. Connect again.');}
  if(!response.ok)throw new Error('Google Drive request failed ('+response.status+'). Your local queue is unchanged.');
  return response;
}
const quoted=s=>"'"+s.replace(/\\/g,'\\\\').replace(/'/g,"\\'")+"'";
async function find(q){
  const url=new URL(api);url.search=new URLSearchParams({q:'trashed = false and '+q,fields:'nextPageToken,files(id,name,mimeType,size)',pageSize:'100',spaces:'drive'});
  const {files,nextPageToken}=await (await request(url)).json();
  if(!Array.isArray(files)||nextPageToken||files.length>1)throw new Error('Ambiguous Google Drive mailbox. No file changed.');
  return files[0]??null;
}
async function folder(){
  if(folderId)return folderId;
  const mime='application/vnd.google-apps.folder';
  const current=await find(`name = ${quoted(folderName)} and mimeType = ${quoted(mime)} and 'root' in parents`);
  const result=current??await (await request(api+'?fields=id',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:folderName,mimeType:mime,parents:['root']})})).json();
  if(typeof result.id!=='string'||!result.id)throw new Error('Could not initialize RING Mailbox.');
  return folderId=result.id;
}
async function readFile(name){
  const f=await find(`name = ${quoted(name)} and ${quoted(await folder())} in parents`);if(!f)return null;
  if(f.mimeType!=='application/json'||!Number.isFinite(Number(f.size))||Number(f.size)>max)throw new Error('Unexpected mailbox file.');
  const response=await request(api+'/'+encodeURIComponent(f.id)+'?alt=media');
  const text=await response.text();if(text.length>max)throw new Error('Mailbox file too large.');
  return JSON.parse(text);
}
async function createFile(name,envelope){
  const boundary='ring_'+crypto.randomUUID(),metadata=JSON.stringify({name,mimeType:'application/json',parents:[await folder()]});
  const body=new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n`,JSON.stringify(envelope),`\r\n--${boundary}--\r\n`]);
  await request(uploadApi+'?uploadType=multipart&fields=id',{method:'POST',headers:{'Content-Type':'multipart/related; boundary='+boundary},body});
}
// The desktop replaces the contents of an existing file with a signed receipt.
// Never upload over a pre-existing file; the receipt stays visible to drive.file.
export async function syncWithTransport(store,token,transport){
  const pair=typeof token==='string'?parsePairing(token):validateStoredPairing(token),ops=await store.listOutbox();let sent=0,accepted=0,waiting=0;
  for(const op of ops){
    const attachments=[];for(const meta of op.payload.attachments??[]){const local=await store.getAttachment(meta.id);if(!local?.blob)throw new Error('A queued attachment is missing.');attachments.push({id:meta.id,data:base64url(new Uint8Array(await local.blob.arrayBuffer()))});}
    const intent=validateIntent(op,attachments),name=mailboxName('up',pair.pairId,op.op_id),existing=await transport.read(name);
    if(existing?.direction==='ack'){await verifyReceipt(pair,op,intent,existing);await store.acceptOperation(op.op_id,op.device_id);accepted++;}
    else if(existing){const remote=await openIntent(pair,existing);if(await intentDigest(remote)!==await intentDigest(intent))throw new Error('Cloud operation does not match the local queue.');waiting++;}
    else{await transport.create(name,await sealIntent(pair,op,attachments));sent++;}
  }
  return {sent,accepted,waiting};
}
export const syncPending=(store,token)=>syncWithTransport(store,token,{read:readFile,create:createFile});

// The phone creates the file so the existing drive.file grant is sufficient.
// Keep this independent from pending captures and their acknowledgement flow.
export async function fetchWindow(pair,device,requestId,intent,transport={read:readFile,create:createFile}){
  const name=mailboxName('up',pair.pairId,requestId).replace('ring-up-','ring-window-');
  const remote=await transport.read(name);
  if(!remote){
    await transport.create(name,await seal(pair,'up',device,requestId,{kind:'window-v1',action:intent.action,version:intent.version}));
    return null;
  }
  if(remote.deviceId!==device||remote.opId!==requestId)throw Error('Unexpected Window reply.');
  if(remote.direction==='up'){
    const request=await unseal(pair,'up',remote);
    if(request?.kind!=='window-v1'||request.action!==intent.action||request.version!==intent.version)throw Error('Window request changed.');
    return null;
  }
  await decodeWindow(pair,remote);
  return remote;
}
export async function decodeWindow(pair,envelope){
  const data=await unseal(pair,'ack',envelope),w=data?.edition;
  if(data?.kind!=='window-v1'||!w||typeof w.version!=='string'||!Number.isFinite(w.at)||!Array.isArray(w.issues)||
    (!w.off&&!w.finished&&(!Array.isArray(w.sections)||!Array.isArray(w.more)||!Array.isArray(w.discovery))))throw Error('Invalid Window edition.');
  return w;
}
export async function fetchRooms(pair,device,requestId,transport={read:readFile,create:createFile}){
  const name=mailboxName('up',pair.pairId,requestId).replace('ring-up-','ring-rooms-');
  const remote=await transport.read(name);
  if(!remote){
    await transport.create(name,await seal(pair,'up',device,requestId,{kind:'room-index-v1'}));
    return null;
  }
  if(remote.deviceId!==device||remote.opId!==requestId)throw new Error('Unexpected room response.');
  if(remote.direction==='up'){
    const request=await unseal(pair,'up',remote);
    if(request?.kind!=='room-index-v1')throw new Error('Unexpected room request.');
    return null;
  }
  await decodeRooms(pair,remote);
  return remote;
}
export async function decodeRooms(pair,envelope){
  const data=await unseal(pair,'ack',envelope);
  const title=x=>typeof x==='string'&&x.length>0&&x.length<=240;
  if(data?.kind!=='room-index-v1'||!Number.isFinite(Date.parse(data.at))||!Array.isArray(data.rooms)||
    !data.rooms.every(r=>title(r?.title)&&Array.isArray(r.projects)&&r.projects.every(title)))
    throw new Error('Invalid room directory.');
  return data;
}
