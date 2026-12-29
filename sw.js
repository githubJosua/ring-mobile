// Cache only the public app shell. Never cache account responses or vault data.
const scope=self.registration.scope;
const prefix='ring-mobile-shell:'+scope+':';
const cacheName=prefix+'v15';
// Holds one share until the page reads it. The separate name keeps it through an update.
const shareCache='ring-mobile-share:'+scope;
// './', not index.html: some hosts redirect index.html, and a redirected page cannot answer a navigation.
const assets=['./','style.css','app.mjs','model.mjs','store.mjs','sync-protocol.mjs','gdrive.mjs','manifest.webmanifest','icon-192.png','icon-512.png']
  .map(file=>new URL(file,scope).href);
const shell=assets[0];
self.addEventListener('install',event=>event.waitUntil((async()=>{
  const cache=await caches.open(cacheName);
  await cache.addAll(assets.map(url=>new Request(url,{cache:'reload'})));
  await self.skipWaiting();
})()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{
  for(const name of await caches.keys())if(name.startsWith(prefix)&&name!==cacheName)await caches.delete(name);
  await self.clients.claim();
})()));
async function receiveShare(request){
  try{
    const form=await request.formData(),cache=await caches.open(shareCache);
    for(const old of await cache.keys())await cache.delete(old);
    const files=form.getAll('images').filter(file=>file instanceof File&&file.size&&file.type.startsWith('image/'));
    for(const [i,file] of files.entries())await cache.put(scope+'shared/'+i,new Response(file,{headers:{'Content-Type':file.type,'X-Name':encodeURIComponent(file.name||'image')}}));
    const text=Object.fromEntries(['title','text','url'].map(key=>[key,String(form.get(key)||'')]));
    await cache.put(scope+'shared/text',new Response(JSON.stringify({...text,files:files.length})));
    return Response.redirect(scope+'?shared=1',303);
  }catch{return Response.redirect(scope+'?shared=failed',303);}
}
self.addEventListener('fetch',event=>{
  if(event.request.method==='POST'&&event.request.url===scope+'share'){event.respondWith(receiveShare(event.request));return;}
  if(event.request.method!=='GET')return;
  const url=new URL(event.request.url);
  if(event.request.mode==='navigate'&&url.href.startsWith(scope)){
    event.respondWith((async()=>{
      const cache=await caches.open(cacheName);
      return await cache.match(shell)||fetch(event.request);
    })());
  }else if(assets.includes(url.href)){
    event.respondWith((async()=>{
      const cache=await caches.open(cacheName);
      return await cache.match(url.href)||fetch(event.request);
    })());
  }
});
