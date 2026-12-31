import {openStore} from './store.mjs';
import {attachmentRecords,describeOperation,limits} from './model.mjs';
import {fetchWindow,decodeWindow,fetchRooms,decodeRooms,connected,disconnect,startGoogleSignIn,syncPending} from './gdrive.mjs';
import {makeStoredPairing} from './sync-protocol.mjs';

const $=id=>document.getElementById(id);
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
let store, tasks=[], outbox=[], selectedFiles=[], filter='open', editedTask=null, refreshGeneration=0;
let savedPairing=null,acceptedItems=[];
const autoSync=()=>$('sync-pilot-consent').checked;
function trySync(){
  if(!document.hidden&&store&&navigator.onLine&&savedPairing&&connected()&&autoSync()&&outbox.length)$('sync-now').click();
}
try{$('sync-pilot-consent').checked=localStorage.getItem('ring.autoSync')==='yes';}catch{}
$('sync-pilot-consent').addEventListener('change',()=>{
  try{localStorage.setItem('ring.autoSync',autoSync()?'yes':'no');}catch{}
  trySync();
});
setInterval(()=>{if(!document.hidden&&store){if(!connected())showSyncConnection();else updateStatus();trySync();}},45000);
window.addEventListener('online',trySync);
let toastTimer, installPrompt, persistenceRequested=false, mediaStream, recorder, recordingTimer, recordingStarting=false;
const views=['door','window','tasks','memory','outbox'];
const dateFormat=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric'});
const timeFormat=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
const formatTime=value=>timeFormat.format(new Date(value));
const sizeLabel=bytes=>bytes>=1024*1024?(bytes/(1024*1024)).toFixed(1)+' MB':Math.ceil(bytes/1024)+' KB';
const broadcast=typeof BroadcastChannel==='function'?new BroadcastChannel('ring-mobile:'+new URL('.',location.href).pathname):null;
let activeView='door';

function notify(text,error=false){
  const notice=$('notice');notice.textContent=text;notice.dataset.error=String(error);notice.hidden=false;
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>{notice.hidden=true;},error?6500:3600);
}
function fail(error){notify(error?.message||'Could not save this change.',true);}
function requireStore(){if(!store)throw new Error('Local storage is not available yet.');return store;}

function navigate(view,updateHash=true){
  if(!views.includes(view))view='door';
  activeView=view;
  if(store){if(view==='tasks')renderTasks();renderOutbox();}
  if(view==='window'&&store){showWindow();void loadWindow();}
  if(view==='outbox'&&store&&!connected())showSyncConnection();
  for(const name of views)$('view-'+name).hidden=name!==view;
  for(const button of document.querySelectorAll('[data-view]')){
    if(button.dataset.view===view)button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  }
  if(updateHash&&location.hash!=='#'+view)history.pushState(null,'','#'+view);
  window.scrollTo({top:0,behavior:'instant'});
}
for(const button of document.querySelectorAll('[data-view],[data-go]'))
  button.addEventListener('click',()=>navigate(button.dataset.view||button.dataset.go));
$('status-link').addEventListener('click',()=>navigate('outbox'));
window.addEventListener('hashchange',()=>navigate(location.hash.slice(1),false));
document.querySelector('.skip').addEventListener('click',event=>{event.preventDefault();$('main').setAttribute('tabindex','-1');$('main').focus();});
navigate(location.hash.slice(1),false);
$('today').textContent=new Intl.DateTimeFormat(undefined,{weekday:'short',month:'short',day:'numeric'}).format(new Date());

function updateStatus(){
  const status=$('status-link');
  status.dataset.offline=String(!navigator.onLine);
  const state=!navigator.onLine?'Offline':!savedPairing?'Pair device':!connected()?'Sign in':!outbox.length?'Synced':'Connected';
  $('status-text').textContent=store?state+(outbox.length?' · '+outbox.length+' pending':''):'Opening storage…';
  $('queue-total').textContent=String(outbox.length);
  $('nav-count').textContent=outbox.length>99?'99+':String(outbox.length);
  $('nav-count').hidden=outbox.length===0;
}
window.addEventListener('online',updateStatus);
window.addEventListener('offline',updateStatus);

function empty(text){return el('div','empty',text);}
function downloadAttachment(id){
  void (async()=>{
    const attachment=await requireStore().getAttachment(id);
    if(!attachment?.blob)throw new Error('This attachment is not available on this device.');
    const url=URL.createObjectURL(attachment.blob),a=document.createElement('a');
    a.href=url;a.download=attachment.name;a.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  })().catch(fail);
}

function renderOperation(op,compact=false){
  const {label,text}=describeOperation(op);
  const item=el('article','entry'),meta=el('div','entry-meta');
  meta.append(el('strong','',label+(op.state==='accepted'?' · Received on laptop':'')),el('time','',formatTime(op.occurred_at)));
  item.append(meta);
  const limit=compact?150:360;
  item.append(el('p','entry-text',text.length>limit?text.slice(0,limit)+'…':text));
  if(!compact&&text.length>limit){
    const details=el('details','entry-context'),summary=el('summary','','Full text');
    details.append(summary,el('p','entry-text',text));item.append(details);
  }
  if(op.payload.context)item.append(el('p','entry-context',op.payload.context));
  if(op.payload.attachments?.length){
    const attachments=el('div','entry-attachments');
    for(const file of op.payload.attachments){
      const button=el('button','',file.name+' · '+sizeLabel(file.bytes));
      button.type='button';button.title='Download '+file.name;button.addEventListener('click',()=>downloadAttachment(file.id));
      attachments.append(button);
    }
    item.append(attachments);
  }
  return item;
}

function renderOutbox(){
  const timeline=[...acceptedItems,...outbox].sort((a,b)=>a.sequence-b.sequence);
  const recent=timeline.filter(op=>op.kind==='capture').slice(-3).reverse();
  if(activeView==='door')$('recent-captures').replaceChildren(...(recent.length?recent.map(op=>renderOperation(op,true)):[empty('No captures yet.')]));
  const memories=timeline.filter(op=>op.kind==='remember').slice().reverse();
  if(activeView==='memory')$('memory-list').replaceChildren(...(memories.length?memories.map(op=>renderOperation(op,true)):[empty('No recent memories.')]));
  if(activeView==='outbox'){
    const pending=outbox.slice().reverse().map(op=>renderOperation(op));
    const history=acceptedItems.slice().reverse().map(op=>renderOperation(op,true));
    $('outbox-list').replaceChildren(...(pending.length?pending:[empty('No pending items.')]),
      ...(history.length?[el('h2','','Recently received'),...history]:[]));
  }
  updateStatus();
}

function renderTasks(){
  const open=tasks.filter(task=>task.status!=='done').length,done=tasks.length-open;
  $('open-count').textContent=String(open);$('done-count').textContent=String(done);
  const relevant=tasks.filter(task=>filter==='all'||(filter==='done'?task.status==='done':task.status!=='done'));
  $('tasks-list').replaceChildren(...(relevant.length?relevant.map(task=>{
    const row=el('article','entry task-row');
    const check=el('button','task-check');check.type='button';check.dataset.status=task.status;
    check.setAttribute('aria-label',task.status==='done'?'Reopen '+task.title:'Complete '+task.title);
    const circle=el('span','',task.status==='done'?'✓':'');circle.setAttribute('aria-hidden','true');check.append(circle);
    check.addEventListener('click',async()=>{
      check.disabled=true;
      try{
        await requireStore().updateTask(task.id,{status:task.status==='done'?'open':'done'},task.last_op_id);
        await changed('Task updated.');
      }catch(error){fail(error);await refresh().catch(()=>{});}
      finally{check.disabled=false;}
    });
    const edit=el('button','task-main');edit.type='button';
    edit.append(el('span','task-title'+(task.status==='done'?' complete':''),task.title));
    const details=[task.due?'Due '+dateFormat.format(new Date(task.due+'T12:00:00')):'',task.context,
      task.status==='doing'?'Doing':task.status==='blocked'?'Blocked':''].filter(Boolean);
    if(details.length)edit.append(el('span','task-subtitle',details.join(' · ')));
    edit.addEventListener('click',()=>openTask(task));
    const arrow=el('span','task-open','›');arrow.setAttribute('aria-hidden','true');
    row.append(check,edit,arrow);return row;
  }):[empty(filter==='done'?'No completed tasks.':'No tasks here yet.')]));
}
for(const button of document.querySelectorAll('[data-filter]'))button.addEventListener('click',()=>{
  filter=button.dataset.filter;
  for(const peer of document.querySelectorAll('[data-filter]'))peer.setAttribute('aria-pressed',String(peer===button));
  renderTasks();
});

async function refresh(){
  const generation=++refreshGeneration;
  const [nextTasks,nextOutbox,recent]=await Promise.all([requireStore().listTasks(),requireStore().listOutbox(),requireStore().recentAccepted()]);
  if(generation!==refreshGeneration)return;
  tasks=nextTasks;outbox=nextOutbox;acceptedItems=recent;if(activeView==='tasks')renderTasks();renderOutbox();
}

async function checkPersistence(request=false){
  if(!navigator.storage?.persisted){$('persist-status').textContent='Storage permission unavailable';return;}
  try{
    let persisted=await navigator.storage.persisted();
    if(request&&!persisted&&navigator.storage.persist&&!persistenceRequested){
      persistenceRequested=true;persisted=await navigator.storage.persist();
    }
    $('persist-status').textContent=persisted?'Persistent storage granted':'Browser-managed storage';
  }catch{$('persist-status').textContent='Browser-managed storage';}
}

async function changed(message,send=true){
  // A commit is already complete before reporting success. A failed refresh
  // must not turn a successful save into an apparent failure/duplicate.
  notify(message);broadcast?.postMessage('changed');void checkPersistence(true);
  try{await refresh();if(send)trySync();}catch{notify('Saved locally. Reopen RING to refresh the view.',true);}
}
broadcast?.addEventListener('message',()=>{if(store)void refresh().catch(fail);});
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&store)void refresh().then(()=>{showSyncConnection();trySync();}).catch(fail);});

function setBusy(form,busy){
  if(busy){
    if(form.dataset.busy==='true')return false;
    form.dataset.busy='true';
    for(const item of form.querySelectorAll('button,input,textarea,select')){
      if(!item.disabled){item.dataset.busyDisabled='true';item.disabled=true;}
    }
  }else{
    form.dataset.busy='false';
    for(const item of form.querySelectorAll('[data-busy-disabled]')){item.disabled=false;delete item.dataset.busyDisabled;}
  }
  return true;
}

function renderFiles(){
  $('attachment-list').replaceChildren(...selectedFiles.map((file,index)=>{
    const chip=el('div','attachment-chip'),name=el('span','',file.name+' · '+sizeLabel(file.size)),remove=el('button','','×');
    name.title=file.name;remove.type='button';remove.setAttribute('aria-label','Remove '+file.name);
    remove.addEventListener('click',()=>{if($('capture-form').dataset.busy==='true')return;selectedFiles.splice(index,1);renderFiles();});
    chip.append(name,remove);return chip;
  }));
}
function addFiles(incoming){
  if($('capture-form').dataset.busy==='true')return;
  const next=selectedFiles.concat([...incoming]);
  try{attachmentRecords(next,()=> 'validation');selectedFiles=next;renderFiles();}
  catch(error){fail(error);}
}
$('attach').addEventListener('click',()=>$('file-input').click());
$('file-input').addEventListener('change',event=>{addFiles(event.target.files);event.target.value='';});
$('capture-form').addEventListener('paste',event=>{
  const files=Array.from(event.clipboardData?.files||[]);
  if(!files.length)return;
  event.preventDefault();addFiles(files);
  const text=event.clipboardData.getData('text/plain');
  if(text&&event.target===$('capture-body')){
    const input=$('capture-body');input.setRangeText(text,input.selectionStart,input.selectionEnd,'end');
  }
});

// Android's share menu posts to the service worker, which keeps the share until this page reads it.
const destination=()=>$('capture-form').elements.namedItem('destination').value;
const hints={
  '':'Choose where this should go.',
  inbox:'',
  project:'Saved as a note in the project or room you choose.',
  todo:'The first line becomes the task, the rest its details.',
  memory:'RING remembers this text. Memory takes no attachments.',
  radar:'Radar often cannot open Instagram or LinkedIn posts from a link. Attach a screenshot that shows the caption, or add a few words. ChatGPT or Claude reads the whole screenshot.'
};
function showDestination(){
  const to=destination(),rooms=!!directory?.rooms?.length,pick=rooms&&(to==='project'||to==='todo');
  const hint=to==='project'&&!rooms?'Type the exact project or room name, or use Load rooms above.':hints[to];
  $('destination-hint').textContent=hint;$('destination-hint').hidden=!hint;
  $('project-field').hidden=!pick;
  $('context-field').hidden=pick||to==='radar'||to==='';
}
for(const input of document.querySelectorAll('[name=destination]'))input.addEventListener('change',showDestination);
$('capture-project').addEventListener('change',event=>setContext(event.target.value));
let sharedIn=false;
async function receiveShare(){
  const state=new URLSearchParams(location.search).get('shared');
  if(!state)return;
  history.replaceState(null,'',location.pathname+'#door');
  navigate('door',false);
  try{
    const scope=new URL('./',location.href).href,cache=await caches.open('ring-mobile-share:'+scope);
    const saved=state==='1'&&await cache.match(scope+'shared/text');
    if(!saved)throw new Error('missing');
    const share=await saved.json(),parts=[],images=[];
    for(const key of ['title','text','url']){
      const value=share[key].trim();
      if(value&&!parts.some(part=>part.includes(value)))parts.push(value);
    }
    for(let i=0;i<share.files;i++){
      const item=await cache.match(scope+'shared/'+i);
      images.push(new File([await item.blob()],decodeURIComponent(item.headers.get('X-Name')),{type:item.headers.get('Content-Type')}));
    }
    if(!parts.length&&!images.length)throw new Error('empty');
    $('capture-body').value=parts.join('\n').slice(0,limits.body-20);
    if(images.length)addFiles(await Promise.all(images.map(forModel)));
    // A share has no default, so nothing goes to the wrong place unnoticed.
    for(const input of document.querySelectorAll('[name=destination]'))input.checked=false;
    showDestination();
    sharedIn=true;
    for(const key of await cache.keys())await cache.delete(key);
  }catch{notify('The shared item did not arrive. Share it again, or attach it here.',true);}
}
// Models read PNG, JPEG and WebP up to a few megabytes. Screenshots pass unchanged; large photos shrink.
async function forModel(file){
  if(!file.type.startsWith('image/'))return file;
  const type=file.type.match(/^image\/(png|jpeg|webp)$/)?.[1];
  if(type&&file.size<=3.5*1024*1024){
    // Some apps share images without a file ending, which the desktop needs.
    return /\.(png|jpe?g|webp)$/i.test(file.name)?file:new File([file],file.name+'.'+type,{type:file.type});
  }
  try{
    const image=await createImageBitmap(file),scale=Math.min(1,2600/Math.max(image.width,image.height));
    const canvas=document.createElement('canvas');
    canvas.width=Math.round(image.width*scale);canvas.height=Math.round(image.height*scale);
    canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);image.close();
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.88));
    return blob?new File([blob],file.name.replace(/\.[^.]*$/,'')+'.jpg',{type:'image/jpeg'}):file;
  }catch{return file;}
}

function stopRecording(){
  clearTimeout(recordingTimer);
  if(recorder&&recorder.state!=='inactive')recorder.stop();
}
function releaseMic(){
  clearTimeout(recordingTimer);mediaStream?.getTracks().forEach(track=>track.stop());
  mediaStream=null;recorder=null;recordingStarting=false;
  $('record').classList.remove('recording');$('record').setAttribute('aria-label','Record voice note');
  $('recording-state').textContent='';$('capture-submit').disabled=false;
}
$('record').addEventListener('click',async()=>{
  if(recorder){stopRecording();return;}
  if(recordingStarting)return;
  if(!navigator.mediaDevices?.getUserMedia||typeof MediaRecorder!=='function'){
    notify('Voice recording is unavailable. You can use Android keyboard dictation.',true);return;
  }
  if(selectedFiles.length>=limits.files){notify('Remove an attachment before recording.',true);return;}
  recordingStarting=true;$('capture-submit').disabled=true;$('recording-state').textContent='Opening mic…';
  try{
    mediaStream=await navigator.mediaDevices.getUserMedia({audio:true});
    const chunks=[];let total=0;
    const capture=new MediaRecorder(mediaStream);recorder=capture;
    capture.ondataavailable=event=>{
      if(event.data.size){chunks.push(event.data);total+=event.data.size;}
      if(total>=limits.fileBytes-512*1024)stopRecording();
    };
    capture.onerror=()=>{releaseMic();notify('Audio recording failed.',true);};
    capture.onstop=()=>{
      const type=capture.mimeType||chunks[0]?.type||'audio/webm';
      const extension=type.includes('mp4')?'m4a':type.includes('ogg')?'ogg':'webm';
      if(chunks.length)addFiles([new File(chunks,'voice-'+new Date().toISOString().replace(/[:.]/g,'-')+'.'+extension,{type})]);
      releaseMic();
    };
    capture.start(500);
    $('record').classList.add('recording');$('record').setAttribute('aria-label','Stop voice recording');
    $('recording-state').textContent='Recording…';
    recordingTimer=setTimeout(stopRecording,120000);
  }catch{releaseMic();notify('Microphone access unavailable. Use Android keyboard dictation instead.',true);}
});
document.addEventListener('visibilitychange',()=>{if(document.hidden&&recorder)stopRecording();});
window.addEventListener('pagehide',()=>{mediaStream?.getTracks().forEach(track=>track.stop());});

$('capture-form').addEventListener('submit',async event=>{
  event.preventDefault();const form=event.currentTarget;
  if(recorder||recordingStarting){notify('Stop recording before saving.',true);return;}
  const to=destination(),text=$('capture-body').value.trimEnd(),context=to==='radar'?'':$('capture-context').value.trim(),chosen=selectedFiles.slice();
  const stop=message=>{notify(message,true);};
  if(!to)return stop('Choose where to send this.');
  if(to==='project'&&!context)return stop('Choose a project or room.');
  if(to==='todo'&&!text.trim())return stop('Write what you want to do.');
  if(to==='memory'&&chosen.length)return stop('Memory takes text only. Remove the attachments or choose another place.');
  if(to==='radar'&&!text.trim()&&!chosen.some(file=>file.type.startsWith('image/')))return stop('Add a link, a screenshot or a few words for Radar.');
  if(!setBusy(form,true))return;
  const label=$('capture-submit').firstChild,normalLabel=label.textContent;
  label.textContent='Saving… ';
  let operation,task;
  try{
    const files=to==='radar'?await Promise.all(chosen.map(forModel)):chosen,store=requireStore();
    if(to==='todo'){
      const [first,...rest]=text.trim().split('\n'),title=first.trim();
      const long=title.length>limits.title;
      task=await store.createTask({title:long?title.slice(0,limits.title-1)+'…':title,details:(long?[title,...rest]:rest).join('\n').trim(),context},files);
    }else if(to==='memory')operation=await store.remember({body:text,context});
    else operation=await store.saveCapture({body:to==='inbox'?text:(text+'\n\n#'+to).trim(),context,files});
    form.reset();$('capture-project').value='';selectedFiles=[];renderFiles();
  }catch(error){fail(error);}
  finally{label.textContent=normalLabel;setBusy(form,false);showDestination();}
  const saved={project:'Saved for '+context+'.',memory:'Saved for Memory.',radar:'Saved for Radar.'}[to]||'Captured on this device.';
  if(task)await changed('Added to To-Do.');
  if(operation)showSaved(operation,saved+(to==='radar'&&!connected()?' Reconnect Google Drive to send it.':''));
});
// The strict IndexedDB transaction has committed. Show its result directly,
// without blocking the composer on a second read of the task and outbox DBs.
// Invalidate earlier reads so they cannot temporarily hide the new entry.
function showSaved(operation,message){
  ++refreshGeneration;
  outbox=[...outbox.filter(op=>op.op_id!==operation.op_id),operation].sort((a,b)=>a.sequence-b.sequence);
  renderOutbox();
  notify(message);broadcast?.postMessage('changed');void checkPersistence(true);trySync();
}
$('memory-form').addEventListener('submit',async event=>{
  event.preventDefault();const form=event.currentTarget;
  const fields={body:$('memory-body').value,context:form.elements.namedItem('context').value};
  if(!setBusy(form,true))return;
  const button=form.querySelector('button[type=submit]'),label=button.firstChild,normalLabel=label.textContent;
  label.textContent='Saving… ';form.setAttribute('aria-busy','true');
  let operation;
  try{operation=await requireStore().remember(fields);form.reset();}
  catch(error){fail(error);}
  finally{label.textContent=normalLabel;form.removeAttribute('aria-busy');setBusy(form,false);}
  if(operation)showSaved(operation,'Saved on this device.');
});

function openTask(task=null){
  if(!store){notify('Local storage is not ready.',true);return;}
  const dialog=$('task-dialog'),form=$('task-form');
  editedTask=task;form.reset();$('task-error').hidden=true;
  $('task-dialog-title').textContent=task?'Edit task':'New task';
  $('archive-task').hidden=!task;
  for(const field of ['title','details','context','due','status'])form.elements.namedItem(field).value=task?.[field]??(field==='status'?'open':'');
  if(!dialog.open)dialog.showModal();
}
$('new-task').addEventListener('click',()=>openTask());
for(const button of document.querySelectorAll('.cancel-dialog'))button.addEventListener('click',()=>$('task-dialog').close());
$('task-dialog').addEventListener('cancel',event=>{if($('task-form').dataset.busy==='true')event.preventDefault();});
$('task-form').addEventListener('submit',async event=>{
  event.preventDefault();const form=event.currentTarget,fields=Object.fromEntries(new FormData(form)),current=editedTask;
  if(!setBusy(form,true))return;
  $('task-error').hidden=true;
  try{
    if(current)await requireStore().updateTask(current.id,fields,current.last_op_id);
    else await requireStore().createTask(fields);
    $('task-dialog').close();await changed(current?'Task updated.':'Task queued on this device.');
  }catch(error){$('task-error').textContent=error.message;$('task-error').hidden=false;}
  finally{setBusy(form,false);}
});
$('archive-task').addEventListener('click',async()=>{
  const current=editedTask;
  if(!current||!confirm('Archive this task?')||!setBusy($('task-form'),true))return;
  try{await requireStore().archiveTask(current.id,current.last_op_id);$('task-dialog').close();await changed('Task archived.');}
  catch(error){$('task-error').textContent=error.message;$('task-error').hidden=false;}
  finally{setBusy($('task-form'),false);}
});

window.addEventListener('beforeinstallprompt',event=>{event.preventDefault();installPrompt=event;$('install').hidden=false;});
$('install').addEventListener('click',async()=>{
  if(!installPrompt)return;
  try{await installPrompt.prompt();}
  catch{notify('Use the browser menu to install RING.',true);}
  finally{installPrompt=null;$('install').hidden=true;}
});
window.addEventListener('appinstalled',()=>{$('install').hidden=true;void checkPersistence(true);});

// A compact, one-branch-at-a-time view. Labels are text nodes, never HTML.
let directory=null,pendingRooms=false,roomBusy=false,roomIndex=-1,listing=false,roomsChanged=()=>{};
function roomButton(label,run,cls=''){
  const b=el('button',cls,label);b.type='button';b.addEventListener('click',run);return b;
}
function setContext(name){
  $('capture-context').value=name;$('capture-project').value=name;
}
function useContext(name){
  setContext(name);
  $('capture-body').focus();
  $('capture-form').scrollIntoView({block:'nearest'});
}
function roomView(){
  const box=$('room-map'),rooms=directory?.rooms||[],room=rooms[roomIndex];
  const load=$('room-load');
  load.textContent=pendingRooms?'Check now':directory?'Refresh':'Load rooms';
  load.disabled=roomBusy;
  $('room-message').textContent=pendingRooms?'Waiting for desktop RING. Keep it open and check again.':
    directory?(rooms.length?'Updated '+formatTime(directory.at):'No rooms yet.'):'Get room and project names from your paired desktop.';
  $('room-mode').hidden=!rooms.length;
  $('room-mode').textContent=listing?'Rings':'List';
  box.replaceChildren();
  if(!rooms.length)return;
  const choose=i=>{
    roomIndex=i;
    // Opening a room also sets the capture context without opening the keyboard.
    if(rooms[i])setContext(rooms[i].title);
    roomView();
  };
  if(listing){
    for(const r of rooms){
      box.append(roomButton(r.title,()=>useContext(r.title),'room-row'));
      for(const name of r.projects)box.append(roomButton(name,()=>useContext(name),'room-row child'));
    }
    return;
  }
  // Everything is always shown. More items use the outer ring and narrower labels.
  const visible=room?room.projects:rooms,items=visible,radius=room||visible.length>4?116:77;
  const width=radius===77?33:Math.min(27,Math.max(12,radius*2*Math.sin(Math.PI/Math.max(2,visible.length))/3.2*1.3));
  const head=el('div','room-path');
  if(room)head.append(roomButton('‹ Rooms',()=>choose(-1)),roomButton(room.title+' ↗',()=>useContext(room.title),'current-room'));
  else head.append(el('span','',rooms.length+' rooms · '+rooms.reduce((n,r)=>n+r.projects.length,0)+' projects'));
  const plot=el('div','mini-ring');
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','-160 -150 320 300');svg.setAttribute('aria-hidden','true');
  const draw=(tag,attrs)=>{
    const shape=document.createElementNS(svg.namespaceURI,tag);
    for(const [key,value] of Object.entries(attrs))shape.setAttribute(key,value);
    svg.append(shape);
  };
  for(const r of [77,116]){
    draw('circle',{r});
    draw('circle',{r:r+4,'stroke-width':2,'stroke-dasharray':'1 6'});
  }
  plot.append(svg);
  const hub=roomButton('RING',()=>room?choose(-1):$('room-panel').open=false,'mini-hub');
  hub.setAttribute('aria-label',room?'All rooms':'Collapse rings');
  plot.append(hub);
  if(room){
    draw('line',{x2:0,y2:-77,class:'spoke'});
    draw('circle',{cx:0,cy:-77,r:5,class:'junction'});
  }
  visible.forEach((item,i)=>{
    const angle=2*Math.PI*i/visible.length-Math.PI/2,r=radius;
    const x=Math.cos(angle)*r,y=Math.sin(angle)*r;
    if(room){
      const delta=angle+Math.PI/2;
      const arc=i?' A96 96 0 '+(delta>Math.PI?1:0)+' 1 '+Math.cos(angle)*96+' '+Math.sin(angle)*96:'';
      draw('path',{d:'M0 -77 V-96'+arc+' L'+x+' '+y,class:'spoke'});
    }else draw('line',{x2:x,y2:y,class:'spoke'});
    const label=room?item:item.title;
    const b=roomButton('',()=>room?useContext(label):choose(i),'mini-node'+(room?' project':''));
    b.title=label;b.setAttribute('aria-label',room?'Use '+label+' for capture':label+' · '+item.projects.length+' projects');
    b.append(el('i'),el('strong','',label));
    if(!room)b.append(el('small','',String(item.projects.length).padStart(2,'0')));
    b.style.left=(50+x/3.2)+'%';b.style.top=(50+y/3)+'%';b.style.width=width+'%';
    plot.append(b);
  });
  box.append(head,plot,el('p','room-hint',room?(items.length?'Tap a project to label your capture.':'No projects. Room selected for capture.'):'Tap a room to see its projects.'));
}
function applyDirectory(data){
  directory=data;roomIndex=-1;
  const names=new Set((data?.rooms||[]).flatMap(r=>[r.title,...r.projects]));
  $('room-options').replaceChildren(...Array.from(names,name=>{const o=el('option');o.value=name;return o;}));
  const option=(name,label=name)=>{const o=el('option','',label);o.value=name;return o;};
  $('capture-project').replaceChildren(option('','Choose…'),...(data?.rooms||[]).map(r=>{
    const group=el('optgroup');group.label=r.title;
    // "Unassigned" only groups projects without a room.
    group.append(...(r.title==='Unassigned'?[]:[option(r.title,r.title+' (room)')]),...r.projects.map(name=>option(name)));
    return group;
  }));
  $('capture-project').value=$('capture-context').value;
  roomsChanged();
  roomView();
}
async function loadRooms(manual=false){
  if(roomBusy||(!manual&&!pendingRooms))return;
  if(!savedPairing||!connected()){
    if(manual){navigate('outbox');showSyncConnection();notify('Connect and sync first, then return to DOOR and load rooms.');}
    return;
  }
  const pair=savedPairing;
  roomBusy=true;$('room-load').disabled=true;
  try{
    const state=await store.roomState(pair.pairId,manual?'request':'read');
    pendingRooms=!!state.pending;
    if(!state.pending)return;
    const result=await fetchRooms(pair,state.device,state.pending);
    if(!result||savedPairing!==pair)return;
    const data=await decodeRooms(pair,result);
    await store.roomState(pair.pairId,'save',result);
    if(savedPairing===pair){pendingRooms=false;applyDirectory(data);$('room-panel').open=true;}
  }catch(error){if(manual)fail(error);}
  finally{roomBusy=false;roomView();}
}
let phoneEdition=null,windowPending=false,windowBusy=false;
function showWindow(){
  const box=$('window-body'),status=$('window-status'),button=$('window-load');
  box.replaceChildren();
  button.disabled=windowBusy;
  button.textContent=windowPending?'Check now':phoneEdition?'Refresh':'Load Window';
  status.textContent=windowPending?'Waiting for the desktop and Google Drive. Keep Window open to check automatically.':
    !savedPairing?'Pair this phone in Outbox and send a capture first.':
    !connected()?'Reconnect Drive in Outbox to refresh.':'Load from your paired desktop while RING is running.';
  if(!phoneEdition)return;
  const w=phoneEdition;
  box.append(el('p','window-label','Desktop edition · '+w.today+' · '+formatTime(w.at)));
  const action=(key,label)=>{
    const b=el('button','secondary',label);b.type='button';b.disabled=windowBusy||windowPending;
    b.onclick=()=>loadWindow(key);return b;
  };
  if(w.off||w.finished){
    box.append(el('p','',w.off?'Today is off. Updates carry forward.':'You’re caught up.'),w.off?action('resume','Resume today'):action('reopen','Reopen edition'));
    return;
  }
  box.append(action('off','I’m off today'));
  if(w.issues.length)box.append(el('p','window-label',w.issues.join(' · ')));
  function row(i){
    const d=el('details','window-row'),heading=el('summary','',i.title);
    heading.append(el('small','',i.meta||i.group));d.append(heading);
    if(i.context)d.append(el('p','','AI context · '+i.context));
    if(i.detail)d.append(el('p','',i.detail));
    if(/^https?:\/\//i.test(i.url||'')){
      const link=el('a','','Open source ↗');link.href=i.url;link.target='_blank';link.rel='noopener noreferrer';d.append(link);
    }
    return i.detail||i.context||i.url?d:el('div','window-row',i.title+' · '+(i.meta||i.group));
  }
  box.append(el('h2','',w.sections.length?'Essentials · ~'+w.minutes+' min':w.issues.length?'No changes in checked sources.':'Nothing new.'));
  for(const s of w.sections)box.append(el('h3','',s.label+' · '+s.count),...s.items.map(row));
  box.append(action('finish','I’m caught up'),el('small','','Closes the edition on desktop too, including further reading.'));
  if(w.more.length){
    const more=el('details','window-row');more.append(el('summary','','Further reading · '+w.more.length),...w.more.map(row));box.append(more);
  }
  if(w.remaining)box.append(el('p','',w.remaining+' additional items on desktop.'));
  const bite=el('details','window-row');
  bite.append(el('summary','','Daily discovery · '+w.discovery[0]),el('p','',w.discovery[1]));box.append(bite);
}
async function loadWindow(action=''){
  if(windowBusy||(!action&&!windowPending))return;
  if(!savedPairing||!connected()){
    if(action){navigate('outbox');showSyncConnection();notify('Connect Google Drive first, then return to Window.');}
    return;
  }
  const pair=savedPairing;
  windowBusy=true;$('window-load').disabled=true;
  try{
    const state=await store.windowState(pair.pairId,action?'request':'read',{action,version:phoneEdition?.version||''});
    if(savedPairing!==pair)return;
    windowPending=!!state.pending;
    if(!windowPending)return;
    const reply=await fetchWindow(pair,state.device,state.pending,state.intent);
    if(!reply||savedPairing!==pair)return;
    const data=await decodeWindow(pair,reply);
    await store.windowState(pair.pairId,'save',reply);
    if(savedPairing===pair){phoneEdition=data;windowPending=false;}
  }catch(error){if(action)fail(error);}
  finally{windowBusy=false;showWindow();}
}
$('window-load').onclick=()=>loadWindow('read');
setInterval(()=>{if(!document.hidden&&navigator.onLine&&activeView==='window')void loadWindow();},15000);
async function restoreWindow(){
  if(savedPairing){
    const pair=savedPairing,state=await store.windowState(pair.pairId);
    const data=state.envelope?await decodeWindow(pair,state.envelope):null;
    if(savedPairing===pair){phoneEdition=data;windowPending=!!state.pending;}
  }
  showWindow();
}
$('room-load').addEventListener('click',()=>loadRooms(true));
$('room-mode').addEventListener('click',()=>{listing=!listing;roomView();});
$('room-panel').addEventListener('toggle',()=>{if(!store)return;try{localStorage.setItem('ring.showRooms',String($('room-panel').open));}catch{}});
setInterval(()=>{if(!document.hidden&&navigator.onLine&&activeView==='door'&&$('room-panel').open)void loadRooms();},20000);
async function restoreRooms(){
  try{$('room-panel').open=localStorage.getItem('ring.showRooms')!=='false';}catch{}
  if(!savedPairing){roomView();return;}
  const state=await store.roomState(savedPairing.pairId);
  pendingRooms=!!state.pending;
  if(state.envelope)applyDirectory(await decodeRooms(savedPairing,state.envelope));
  roomView();
}

function showSyncConnection(){
  updateStatus();const signedIn=connected();$('sync-connected').hidden=!signedIn;$('sync-signin').hidden=signedIn;
  $('sync-pair-field').hidden=!!savedPairing;$('sync-paired').hidden=!savedPairing;$('sync-forget').hidden=!savedPairing;
  $('sync-signin').textContent=savedPairing?'Reconnect Google Drive':'Connect Google Drive';
  $('sync-state').textContent=signedIn?(savedPairing?'Google Drive connected. Device pairing saved.':'Google Drive connected. Enter your desktop pairing token once.'):(savedPairing?'Device pairing saved. Reconnect Google Drive when you want to sync.':'Pair your device to deliver saved items.');
  if(signedIn||savedPairing)$('sync-settings').open=true;
}
$('sync-signin').addEventListener('click',async()=>{
  try{await startGoogleSignIn($('sync-client').value.trim());showSyncConnection();trySync();void loadRooms();}catch(error){fail(error);}
});
$('sync-disconnect').addEventListener('click',()=>{disconnect();$('sync-pair').value='';showSyncConnection();});
$('sync-forget').addEventListener('click',async()=>{
  if($('sync-now').disabled||!savedPairing||!confirm('Forget this device pairing? Your queue stays on this phone. You will need the same desktop pairing token to sync again.'))return;
  try{await requireStore().forgetPairing();savedPairing=null;phoneEdition=null;windowPending=false;showWindow();pendingRooms=false;applyDirectory(null);$('sync-pair').value='';showSyncConnection();}catch(error){fail(error);}
});
$('sync-now').addEventListener('click',async()=>{
  if(!connected()){showSyncConnection();return;}
  const button=$('sync-now');if(button.disabled)return;button.disabled=true;button.textContent='Syncing…';$('sync-disconnect').disabled=true;
  try{
    const local=requireStore(),pair=savedPairing??await makeStoredPairing($('sync-pair').value);
    const {sent,accepted,waiting}=await syncPending(local,pair);
    if(!savedPairing){await local.savePairing(pair);savedPairing=pair;$('sync-pair').value='';showSyncConnection();}
    $('sync-state').textContent=`${sent} sent, ${waiting} waiting, ${accepted} accepted by desktop. Sent entries stay queued until a verified receipt returns.`;
    await changed(`${accepted} received · ${sent} sent`,false);
  }catch(error){fail(error);if(!connected())showSyncConnection();}
  finally{button.disabled=false;button.textContent='Sync now';$('sync-disconnect').disabled=false;}
});

async function boot(){
  roomsChanged=showDestination;
  try{
    store=await openStore();
    try{savedPairing=await store.getPairing();}catch{notify('Could not load the saved pairing. Your queue is unchanged.',true);}
    await restoreWindow().catch(()=>notify('Could not read Window. Refresh the edition.',true));
    await restoreRooms().catch(()=>notify('Could not read rooms. Refresh the directory.',true));
    await refresh();showSyncConnection();
    await receiveShare();
    // The rings load above the form, so bring the shared text into view afterwards.
    if(sharedIn)$('capture-form').scrollIntoView({block:'center'});
    trySync();document.documentElement.dataset.ready='true';
    void checkPersistence();
  }catch(error){
    $('status-link').dataset.error='true';$('status-text').textContent='Storage unavailable';
    fail(error);document.documentElement.dataset.ready='error';
  }
  showSyncConnection();
  try{
    if(!('serviceWorker' in navigator))throw new Error('Offline shell unavailable.');
    await navigator.serviceWorker.register('./sw.js');
    await navigator.serviceWorker.ready;$('offline-status').textContent='Offline access ready';
  }catch{$('offline-status').textContent='Offline app not ready';}
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&store&&!connected())showSyncConnection();});
void boot();
