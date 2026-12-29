// Public, device-independent operation schema. Do not embed vault data here.
export const schemaVersion=1;
export const statuses=['open','doing','blocked','done'];
export const limits={body:64000,title:240,context:240,detail:16000,files:8,fileBytes:20*1024*1024,totalBytes:32*1024*1024};

export function textField(value,max,label,required=false){
  if(typeof value!=='string')throw new Error(label+' must be text.');
  if(value.length>max)throw new Error(label+' is too long.');
  if(required&&!value.trim())throw new Error('Enter '+label.toLowerCase()+'.');
  return value;
}

export function validDate(value=''){
  if(value==='')return '';
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))throw new Error('Choose a valid date.');
  const date=new Date(value+'T00:00:00Z');
  if(!Number.isFinite(date.valueOf())||date.toISOString().slice(0,10)!==value)throw new Error('Choose a valid date.');
  return value;
}

export function normalizeTask(input){
  const status=input.status??'open';
  if(!statuses.includes(status))throw new Error('Choose a valid status.');
  return {title:textField(input.title,limits.title,'Task title',true).trim(),
    details:textField(input.details??'',limits.detail,'Details'),
    context:textField(input.context??'',limits.context,'Project or room').trim(),
    due:validDate(input.due??''),status};
}

export function attachmentRecords(files,uuid=()=>crypto.randomUUID()){
  if(!Array.isArray(files)||files.length>limits.files)throw new Error('Choose up to '+limits.files+' attachments.');
  let bytes=0;
  return files.map(file=>{
    if(!(file instanceof Blob)||file.size>limits.fileBytes)throw new Error('Each attachment must be under 20 MB.');
    bytes+=file.size;
    if(bytes>limits.totalBytes)throw new Error('Attachments together must be under 32 MB.');
    const name=String(file.name||'attachment').replace(/[\\/\u0000-\u001f]/g,'_').slice(0,180)||'attachment';
    return {id:uuid(),name,mime:String(file.type||'application/octet-stream').slice(0,160),bytes:file.size,blob:file};
  });
}

export function capturePayload(text,context,attachments){
  const body=textField(text,limits.body,'Capture');
  if(!body.trim()&&!attachments.length)throw new Error('Add a thought or an attachment.');
  return {body,context:textField(context??'',limits.context,'Project or room').trim(),
    attachments:attachments.map(({id,name,mime,bytes})=>({id,name,mime,bytes}))};
}

export function memoryPayload(text,context){
  return {body:textField(text,limits.body,'Memory',true),
    context:textField(context??'',limits.context,'Project or room').trim()};
}

// The desktop reads the last line of a capture to know where it belongs.
export const marker=/(?:^|\n\n)#(radar|project|task [0-9a-f-]{36})$/;

export function describeOperation(operation){
  const p=operation.payload;
  switch(operation.kind){
    case 'capture': {
      const to=marker.exec(p.body)?.[1]||'',text=p.body.replace(marker,'');
      return {label:to==='radar'?'Radar':to==='project'?'Project note':to?'Task files':'Capture',text:text||p.attachments.map(file=>file.name).join(', ')};
    }
    case 'remember': return {label:'Memory',text:p.body};
    case 'task.create': return {label:'New task',text:p.title};
    case 'task.update': return {label:'Task edit',text:p.title};
    case 'task.archive': return {label:'Task archived',text:p.title};
    default: return {label:'Unknown operation',text:''};
  }
}

export function taskOrder(a,b){
  return (a.due||'9999-99-99').localeCompare(b.due||'9999-99-99')||
    a.created_at.localeCompare(b.created_at)||a.id.localeCompare(b.id);
}
