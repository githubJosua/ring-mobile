import {schemaVersion,normalizeTask,attachmentRecords,capturePayload,memoryPayload,taskOrder} from './model.mjs';
import {validateStoredPairing} from './sync-protocol.mjs';

const request=req=>new Promise((resolve,reject)=>{
  req.onsuccess=()=>resolve(req.result);
  req.onerror=()=>reject(req.error||new Error('Local storage request failed.'));
});

function databaseName(){
  // Separate app paths within an origin. This is not an origin security boundary.
  return 'ring-mobile:'+new URL('.',location.href).pathname;
}

export async function openStore({name=databaseName(),factory=globalThis.indexedDB,uuid=()=>crypto.randomUUID(),now=()=>new Date().toISOString()}={}){
  if(!factory)throw new Error('This browser does not provide offline storage.');
  const db=await new Promise((resolve,reject)=>{
    const open=factory.open(name,2);
    open.onupgradeneeded=()=>{
      const d=open.result;
      if(d.objectStoreNames.contains('outbox')){
        open.transaction.objectStore('outbox').createIndex('byState',['state','sequence']);return;
      }
      d.createObjectStore('meta',{keyPath:'key'});
      const outbox=d.createObjectStore('outbox',{keyPath:'op_id'});
      outbox.createIndex('byState',['state','sequence']);
      outbox.createIndex('sequence','sequence',{unique:true});
      d.createObjectStore('tasks',{keyPath:'id'});
      const attachments=d.createObjectStore('attachments',{keyPath:'id'});
      attachments.createIndex('operation','op_id');
    };
    open.onblocked=()=>reject(new Error('Close other RING windows and reopen this app.'));
    open.onerror=()=>reject(open.error||new Error('Could not open local storage.'));
    open.onsuccess=()=>resolve(open.result);
  });
  db.onversionchange=()=>db.close();

  async function transaction(stores,mode,run){
    // Durability is requested for captures; older engines may ignore this hint.
    let tx;
    try{tx=db.transaction(stores,mode,mode==='readwrite'?{durability:'strict'}:undefined);}
    catch(error){if(error instanceof TypeError)tx=db.transaction(stores,mode);else throw error;}
    const completed=new Promise((resolve,reject)=>{
      tx.oncomplete=resolve;
      tx.onabort=()=>reject(tx.error||new Error('Local save was interrupted.'));
      tx.onerror=()=>reject(tx.error||new Error('Local save failed.'));
    });
    // Attach a handler immediately, even if a pending request rejects first.
    completed.catch(()=>{});
    try{
      const value=await run(tx);
      await completed;
      return value;
    }catch(error){
      try{tx.abort();}catch{}
      await completed.catch(()=>{});
      throw error;
    }
  }

  async function nextOperation(tx,{kind,payload,entityId,baseRevision=null,dependsOn=null,opId=uuid(),time=now()}){
    const meta=tx.objectStore('meta');
    let device=await request(meta.get('device'));
    if(!device){device={key:'device',value:uuid()};await request(meta.add(device));}
    const counter=await request(meta.get('sequence'));
    const sequence=(counter?.value??0)+1;
    await request(meta.put({key:'sequence',value:sequence}));
    // In Phase 2 the only valid scope is personal; context is a label, not
    // permission or an instruction to grant access.
    const op={schema:schemaVersion,op_id:opId,sequence,device_id:device.value,scope_id:'personal',
      kind,entity_id:entityId,base_revision:baseRevision,depends_on:dependsOn,
      occurred_at:time,state:'pending',payload};
    await request(tx.objectStore('outbox').add(op));
    return op;
  }

  async function saveCapture({body='',context='',files=[]}){
    const attachments=attachmentRecords(files,uuid);
    const payload=capturePayload(body,context,attachments);
    return transaction(['meta','outbox','attachments'],'readwrite',async tx=>{
      const op=await nextOperation(tx,{kind:'capture',payload,entityId:uuid()});
      for(const file of attachments)await request(tx.objectStore('attachments').add({...file,op_id:op.op_id}));
      return op;
    });
  }

  async function remember({body='',context=''}){
    const payload=memoryPayload(body,context);
    return transaction(['meta','outbox'],'readwrite',tx=>nextOperation(tx,{kind:'remember',payload,entityId:uuid()}));
  }

  // Files follow the task as their own operation, saved in the same step.
  async function createTask(input,files=[]){
    const fields=normalizeTask(input),id=uuid(),time=now(),attachments=attachmentRecords(files,uuid);
    return transaction(['meta','outbox','tasks','attachments'],'readwrite',async tx=>{
      const op=await nextOperation(tx,{kind:'task.create',payload:fields,entityId:id,time});
      const task={id,...fields,created_at:time,updated_at:time,remote_revision:null,last_op_id:op.op_id,archived:false};
      await request(tx.objectStore('tasks').add(task));
      if(attachments.length){
        const extra=await nextOperation(tx,{kind:'capture',payload:capturePayload('#task '+id,'',attachments),entityId:uuid(),time});
        for(const file of attachments)await request(tx.objectStore('attachments').add({...file,op_id:extra.op_id}));
      }
      return task;
    });
  }

  async function changeTask(id,input,expectedOp,archive=false){
    return transaction(['meta','outbox','tasks'],'readwrite',async tx=>{
      const tasks=tx.objectStore('tasks'), previous=await request(tasks.get(id));
      if(!previous||previous.archived)throw new Error('This task is no longer available.');
      if(expectedOp!==previous.last_op_id)throw new Error('The task changed in another window. Reopen it before editing.');
      const fields=normalizeTask({...previous,...input});
      if(!archive&&Object.keys(fields).every(key=>fields[key]===previous[key]))return previous;
      const time=now();
      const op=await nextOperation(tx,{kind:archive?'task.archive':'task.update',
        payload:archive?{title:previous.title}:fields,entityId:id,baseRevision:previous.remote_revision,
        dependsOn:previous.last_op_id,time});
      const task={...previous,...fields,archived:archive,updated_at:time,last_op_id:op.op_id};
      await request(tasks.put(task));
      return task;
    });
  }

  const listTasks=()=>transaction(['tasks'],'readonly',async tx=>(await request(tx.objectStore('tasks').getAll()))
    .filter(task=>!task.archived).sort(taskOrder));
  const listOutbox=()=>transaction(['outbox'],'readonly',tx=>request(tx.objectStore('outbox').index('byState')
    .getAll(IDBKeyRange.bound(['pending',0],['pending',Number.MAX_SAFE_INTEGER]))));
  const recentAccepted=()=>transaction(['outbox'],'readonly',tx=>new Promise((resolve,reject)=>{
    const items=[],cursor=tx.objectStore('outbox').index('byState').openCursor(
      IDBKeyRange.bound(['accepted',0],['accepted',Number.MAX_SAFE_INTEGER]),'prev');
    cursor.onerror=()=>reject(cursor.error);
    cursor.onsuccess=()=>{
      const row=cursor.result;
      if(!row||items.length===30)return resolve(items.reverse());
      items.push(row.value);row.continue();
    };
  }));
  const getAttachment=id=>transaction(['attachments'],'readonly',tx=>request(tx.objectStore('attachments').get(id)));
  const getPairing=()=>transaction(['meta'],'readonly',async tx=>{
    const record=await request(tx.objectStore('meta').get('sync-pairing'));
    return record?validateStoredPairing(record.value):null;
  });
  const savePairing=pair=>transaction(['meta'],'readwrite',async tx=>{
    validateStoredPairing(pair);const meta=tx.objectStore('meta'),previous=await request(meta.get('sync-pairing'));
    if(previous)throw new Error('A pairing is already saved. Reopen RING to use it.');
    await request(meta.add({key:'sync-pairing',value:pair}));return pair;
  });
  const requestState=(key,pairId,action='read',response)=>transaction(['meta'],action==='read'?'readonly':'readwrite',async tx=>{
    const meta=tx.objectStore('meta');
    const device=(await request(meta.get('device')))?.value;
    const current=(await request(meta.get('sync-pairing')))?.value;
    if(current?.pairId!==pairId)throw new Error('Reopen RING to reload the pairing.');
    const record=await request(meta.get(key))||{key,pairId};
    if(record.pairId!==pairId)throw new Error('Room pairing changed.');
    if(action==='request'&&!record.pending){
      if(!device)throw new Error('Sync a capture with your desktop first.');
      if(key==='window-index')record.intent=response;
      record.pending=uuid();await request(meta.put(record));
    }
    if(action==='save'){
      if(!response||response.opId!==record.pending||response.deviceId!==device||response.pairId!==pairId)throw new Error('Room request changed.');
      record.envelope=response;delete record.pending;delete record.intent;await request(meta.put(record));
    }
    return {...record,device};
  });
  const roomState=(...args)=>requestState('room-index',...args);
  const windowState=(...args)=>requestState('window-index',...args);
  const forgetPairing=()=>transaction(['meta'],'readwrite',tx=>{
    const meta=tx.objectStore('meta');
    return Promise.all(['sync-pairing','room-index','window-index'].map(key=>request(meta.delete(key))));
  });
  async function acceptOperation(id,deviceId){
    return transaction(['outbox'],'readwrite',async tx=>{
      const box=tx.objectStore('outbox'),op=await request(box.get(id));
      if(!op||op.device_id!==deviceId)throw new Error('Receipt does not match a local operation.');
      if(op.state==='accepted')return;
      if(op.state!=='pending')throw new Error('Unexpected local operation state.');
      // Keep the operation and all attachments. Only a verified desktop
      // receipt changes the pending status; never delete from the local DB.
      await request(box.put({...op,state:'accepted',accepted_at:now()}));
    });
  }
  return {saveCapture,remember,createTask,updateTask:(id,fields,expectedOp)=>changeTask(id,fields,expectedOp),
    archiveTask:(id,expectedOp)=>changeTask(id,{},expectedOp,true),listTasks,listOutbox,recentAccepted,getAttachment,acceptOperation,roomState,windowState,getPairing,savePairing,forgetPairing,close:()=>db.close()};
}
