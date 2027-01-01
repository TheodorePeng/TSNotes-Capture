import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.TSNOTES_SHARED_LIBRARY=true
const panel={url:'chrome-extension://shared-test/panel.html',documentId:'sidebar'}
const activeMedia={key:'youtube:shared',title:'测试',url:'https://www.youtube.com/watch?v=shared'}
const clientId='c4659cb7-fffd-4d45-ad35-e60506ce7d04'
const prefs={},session={}
const nativeCalls=[]
let browserMessage,browserConnect,diskDraft,kmPort,otherWriter=true
let mediaReady=true,injections=0,hostPermission=true
const events=()=>({
  listeners:[],
  addListener(callback){this.listeners.push(callback)},
  fire(...args){for(const callback of this.listeners)callback(...args)}
})
globalThis.chrome={
  action:{onClicked:events()},
  alarms:{onAlarm:events(),async get(){},async create(){},async clear(){}},
  permissions:{onAdded:events(),onRemoved:events(),async contains({origins}){return hostPermission && origins.includes('https://www.youtube.com/*')}},
  windows:{async get(){return {focused:true}}},
  scripting:{async executeScript(){injections++;mediaReady=true}},
  tabs:{onUpdated:events(),onRemoved:events(),
    async query(){return [{id:7,windowId:3,url:activeMedia.url}]},
    async sendMessage(id,message){
      if(!mediaReady)throw Error('Receiving end does not exist')
      return {data:{identity:activeMedia,ms:1234,image:message.action==='captureScreenshot'?'data:image/webp;base64,UklGRgAAAABXRUJQ':undefined}}
    }},

  storage:{
    local:{async get(key){return {[key]:prefs[key]}},async set(values){Object.assign(prefs,values)}},
    onChanged:events(),
    session:{async get(key){return {[key]:session[key]}},async set(values){Object.assign(session,values)},
      async remove(key){for(const field of [key].flat())delete session[field]}}
  },
  runtime:{
    onStartup:events(),onInstalled:events(),
    getURL:path=>'chrome-extension://shared-test/'+path,
    onMessage:{addListener(callback){browserMessage=callback}},
    onConnect:{addListener(callback){browserConnect=callback}},
    async sendMessage(){},
    connectNative(){
      const onMessage=events(),onDisconnect=events()
      return {onMessage,onDisconnect,disconnect(){onDisconnect.fire()},postMessage(message){
        nativeCalls.push(message)
        if(message.km==='listen'){kmPort=onMessage;return}
        if(message.km==='result')return
        const {id,op}=message
        let value=true
        if(op==='open')value={path:message.path,id:'fixture-library'}
        if(op==='acquire')value={writable:!otherWriter,lease:otherWriter?null:1}
        if(op==='get')value=diskDraft ?? null
        if(op==='save')diskDraft=message.draft
        queueMicrotask(()=>onMessage.fire({id,part:0,last:true,chunk:JSON.stringify({ok:true,value})}))
      }}
    }
  }
}
await import('../src/worker.js')

const send=(type,parameters={},sender=panel)=>new Promise(resolve=>{
  browserMessage({type,tabId:7,key:activeMedia.key,clientId,libraryId:prefs.sharedLibrary?.id,libraryPath:prefs.sharedLibrary?.path,...parameters},sender,resolve)
})

test('shared worker refuses unconfigured or occupied writes and releases the last view',async()=>{
  const port={name:'tsnotes-editor',sender:panel,onMessage:events(),onDisconnect:events(),postMessage(){}}
  browserConnect(port)
  port.onMessage.fire({clientId})
  assert.equal((await send('claimDraft')).code,'library_required')
  await send('configureLibrary',{path:'/tmp/shared fixture'})
  assert.deepEqual((await send('claimDraft')).data,{writable:false,busy:true})
  assert.equal((await send('saveDraft',{draft:activeMedia,revision:0})).code,'draft_busy')
  assert.equal((await send('external',{action:'insertTimestamp'},{tab:{id:7},frameId:0})).code,'not_enabled')
  otherWriter=false
  assert.equal((await send('claimDraft')).data.writable,true)
  const draft={...activeMedia,text:'- 交接',revision:1,updated:1}
  assert.equal((await send('saveDraft',{draft,revision:0})).data,true)
  assert.deepEqual((await send('getDraft')).data,draft)
  port.onDisconnect.fire()
  assert.equal((await send('renewDraft')).data,false)
  assert.equal(nativeCalls.filter(message=>message.op==='release').length,1)
  assert.equal(nativeCalls.filter(message=>message.op==='save').length,1)
  assert.equal((await send('configureLibrary',{path:'/tmp/another fixture'})).data.path,'/tmp/another fixture')
  assert.equal((await send('getDraft',{libraryPath:'/tmp/shared fixture'})).code,'library_changed')
})


test('native KM captures a new authorized video without a panel and releases temporary ownership',async()=>{
  assert.equal(prefs.kmDisabledOrigins,undefined)
  chrome.storage.onChanged.fire({sharedLibrary:true},'local')
  await new Promise(resolve=>setImmediate(resolve))
  assert.ok(kmPort)
  let n=0
  const capture=async action=>{
    const requestId='a145701e-208b-4abd-9a1e-13ddb2c3e00'+(++n)
    kmPort.fire({km:'request',requestId,action,expires:Date.now()+5000})
    for(let tries=0;tries<50;tries++){
      const result=nativeCalls.find(call=>call.km==='result' && call.requestId===requestId)
      if(result)return result
      await new Promise(resolve=>setTimeout(resolve,10))
    }
    assert.fail('Native KM did not receive a response')
  }
  diskDraft=undefined
  mediaReady=false
  assert.equal((await capture('status')).code,'ready')
  assert.equal(injections,1)
  assert.equal(diskDraft,undefined)
  assert.equal((await capture('insertTimestamp')).code,'saved')
  assert.equal(diskDraft.revision,1)
  assert.equal((await capture('captureScreenshot')).code,'saved')
  assert.equal(diskDraft.revision,2)
  const committed=nativeCalls.findLast(call=>call.op==='save')
  assert.match(diskDraft.text,new RegExp(committed.image.id))
  assert.match(diskDraft.text,/0:01/)
  assert.equal(nativeCalls.filter(call=>call.op==='release').length,3)
  otherWriter=true
  assert.equal((await capture('captureScreenshot')).code,'draft_busy')
  assert.equal(diskDraft.revision,2)
  const origin='https://www.youtube.com/*'
  await send('setKMSite',{origin,enabled:false})
  assert.deepEqual(prefs.kmDisabledOrigins,[origin])
  assert.equal((await capture('insertTimestamp')).code,'access_required')
  await send('setKMSite',{origin,enabled:true})
  assert.deepEqual(prefs.kmDisabledOrigins,[])
  hostPermission=false
  assert.equal((await capture('insertTimestamp')).code,'access_required')
  assert.equal(diskDraft.revision,2)
})
