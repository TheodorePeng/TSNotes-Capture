import test from 'node:test'
import assert from 'node:assert/strict'
import 'fake-indexeddb/auto'
import { getDraft,imagesFor,listDrafts,removeDraft,saveDraft } from '../src/store.js'
import { externalRequest } from '../src/bridge.js'

const href='https://www.bilibili.com/video/BV1cS4y1A7p2/'
const identity={key:'bilibili:worker-test',url:href,title:'Fixture video'}
const pending=new Map()
let handler,actionClick,tabActive=true,windowFocused=true,mediaCalls=0,changed=[]
globalThis.chrome={
  action:{onClicked:{addListener(listener){actionClick=listener}}},
  tabs:{
    onUpdated:{addListener(){}},onRemoved:{addListener(){}},
    async get(){return {active:tabActive,windowId:3}},
    async sendMessage(_,message){
      if(message.expectedUrl && message.expectedUrl!==href)return {error:'target changed',code:'target_changed'}
      mediaCalls++
      const data={identity,ms:426869}
      if(message.action==='captureScreenshot')data.image='data:image/webp;base64,AA=='
      return {data}
    }
  },
  windows:{async get(){return {focused:windowFocused}}},
  sidePanel:{async open(){}},
  scripting:{async executeScript(){}},
  storage:{local:{async get(){return {}},async set(){}},session:{
    async get(key){return {[key]:pending.get(key)}},
    async set(values){for(const [key,value] of Object.entries(values))pending.set(key,value)},
    async remove(key){for(const field of [key].flat())pending.delete(field)}
  }},
  runtime:{
    getURL:path=> 'chrome-extension://test/'+path,
    onMessage:{addListener(listener){handler=listener}},
    async sendMessage(event){changed.push(event)}
  }
}
await import('../src/worker.js')

const page={tab:{id:7},frameId:0}
const panel={url:'chrome-extension://test/panel.html',documentId:'sidebar'}
const send=(message,sender)=>new Promise(resolve=>handler(message,sender,resolve))

test('external request check rejects target mismatch and unknown privileges',()=>{
  assert.equal(externalRequest({action:'deleteDraft',requestId:'r'},href).code,'unsupported_action')
  assert.equal(externalRequest({action:'status',requestId:'r',payload:{expectedUrl:'https://example.org'}},href).code,'target_changed')
  assert.equal(externalRequest({action:'status',requestId:'r',payload:{pause:'wrong'}},href).code,'invalid_request')
  assert.deepEqual(externalRequest({action:'status',requestId:'r'},href).message.expectedUrl,href)
})

test('KM gate, capture, persistence, duplicate protection and scoped cleanup',async()=>{
  const status={type:'external',action:'status',id:'check',expectedUrl:href}
  assert.equal((await send(status,page)).code,'not_enabled')
  await send({type:'arm',tabId:7},panel)
  tabActive=false
  assert.equal((await send(status,page)).code,'inactive_tab')
  tabActive=true
  windowFocused=false
  assert.equal((await send(status,page)).code,'unfocused_window')
  windowFocused=true
  assert.equal((await send(status,page)).code,'ready')
  assert.equal((await send({...status,expectedUrl:'https://example.org'},page)).code,'target_changed')
  // Source mode shares the same draft lease and pauses external writes.
  await send({type:'claimDraft',tabId:7,key:identity.key},panel)
  const context={key:identity.key,revision:0,dirty:false,sourceMode:true}
  await send({type:'context',tabId:7,context},panel)
  assert.equal((await send({...status,action:'insertTimestamp',id:'source-blocked'},page)).code,'draft_busy')
  assert.equal(await getDraft(identity.key),undefined)
  await send({type:'context',tabId:7,context:{...context,sourceMode:false}},panel)
  const request={...status,action:'captureScreenshot',id:'shot-1'}
  assert.equal((await send(request,page)).code,'saved')
  const count=mediaCalls
  assert.equal((await send(request,page)).code,'duplicate_request')
  assert.equal(mediaCalls,count)
  const stored=await getDraft(identity.key)
  const images=await imagesFor(identity.key)
  assert.equal(images[0].blob.type,'image/webp')
  assert.match(stored.text,/#capture-t=426869/)
  assert.ok(stored.text.includes(images[0].id))
  assert.equal(changed.at(-1).key,identity.key)
  const other={...identity,key:'other',text:'- another',revision:1}
  await saveDraft(other,0)
  await assert.rejects(saveDraft({...stored,text:'overwrite'},0))
  assert.equal((await listDrafts()).length,2)
  await removeDraft(identity.key,stored.revision)
  assert.equal((await imagesFor(identity.key)).length,0)
  assert.equal((await getDraft(other.key)).text,'- another')
})

test('floating workspace authenticates its document and transfers the draft without dual writes',async()=>{
  const frame={...panel,documentId:'float',tab:{id:7},frameId:3}
  assert.match((await send({type:'listDrafts'},frame)).error,/未获授权/)
  assert.equal((await send({type:'claimDraft',tabId:7,key:identity.key},panel)).data.writable,true)
  assert.equal((await send({type:'openFloat',tabId:7,key:identity.key,state:{revision:0,position:3}},panel)).data,true)
  const token=pending.get('float-mount-7').token
  assert.match((await send({type:'claimFloat',token:'wrong'},frame)).error,/授权无效/)
  assert.equal((await send({type:'claimFloat',token},frame)).data.tabId,7)
  assert.match((await send({type:'claimFloat',token},frame)).error,/授权无效/)
  const claim=await send({type:'claimDraft',key:identity.key},frame)
  assert.deepEqual(claim.data,{writable:true,state:{revision:0,position:3}})
  assert.match((await send({type:'saveDraft',tabId:7,key:identity.key},panel)).error,/没有此草稿的编辑权/)
  assert.equal((await send({type:'openSide',key:identity.key,state:{revision:0,position:6}},frame)).data,true)
  assert.deepEqual((await send({type:'claimDraft',tabId:7,key:identity.key},panel)).data,{writable:true,state:{revision:0,position:6}})
})

test('Ego side panels without a documentId retain separate edit leases',async()=>{
  const native={url:panel.url}
  const first='cb02663b-7641-4e11-8fe5-00f8851399bb'
  const second='2df707ef-6886-4cc3-bde8-568bb21bd09f'
  const key='native-side-panel-fallback'
  const claim={type:'claimDraft',tabId:7,key}
  assert.equal((await send({...claim,clientId:first},native)).data.writable,true)
  assert.equal((await send({...claim,clientId:second},native)).data.writable,false)
  assert.match((await send({type:'cancelReplay',tabId:7,request:'missing',clientId:first},native)).code,/saved/)
})

test('selective image requests return only matching attachment IDs for the draft',async()=>{
  const key='selective-test'
  const id='aaaa.webp'
  const other='bbbb.webp'
  const blob=new Blob([new Uint8Array([1,2,3])],{type:'image/webp'})
  await saveDraft({key,revision:1,text:'- Image'},0,{key,id,blob})
  await saveDraft({key:'elsewhere',revision:1,text:'- Image'},0,{key:'elsewhere',id:other,blob})
  assert.deepEqual((await send({type:'imageKeysFor',key},panel)).data,[id])
  const result=await send({type:'imagesFor',key,ids:[id,id,other,'cccc.webp']},panel)
  assert.deepEqual(result.data.map(img=>img.id),[id])
  assert.equal(result.data[0].base64,'AQID')
})

test('toolbar activation notifies the panel after media injection completes',async()=>{
  changed=[]
  let injected
  const old=chrome.scripting.executeScript
  chrome.scripting.executeScript=()=>new Promise(resolve=>{injected=resolve})
  try{
    actionClick({id:7})
    assert.deepEqual(changed,[])
    injected()
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(changed,[{type:'captureMediaChanged',tabId:7}])
  }finally{
    chrome.scripting.executeScript=old
  }
})

test('recovery injects once when the page listener disappeared and reports lost access',async()=>{
  const oldSend=chrome.tabs.sendMessage
  const oldInject=chrome.scripting.executeScript
  let connected=false
  let injections=0
  chrome.tabs.sendMessage=async(...args)=>{
    if(!connected)throw Error('Could not establish connection. Receiving end does not exist.')
    return oldSend(...args)
  }
  chrome.scripting.executeScript=async()=>{injections++;connected=true}
  try{
    const probe={type:'probe',tabId:7}
    assert.equal((await send(probe,panel)).code,'receiver_missing')
    const recover={...probe,recover:true}
    const results=await Promise.all([send(recover,panel),send(recover,panel)])
    assert.ok(results.every(result=>result.data.identity.key===identity.key))
    assert.equal(injections,1)
    connected=false
    chrome.scripting.executeScript=async()=>{throw Error('Cannot access contents of the page')}
    assert.equal((await send(recover,panel)).code,'access_required')
  }finally{
    chrome.tabs.sendMessage=oldSend
    chrome.scripting.executeScript=oldInject
  }
})

test('image cleanup confirms only previewed files and protects references and undo history',async()=>{
  const image=async (key,id,text='- 草稿')=>{
    const current=await getDraft(key)
    const revision=current?.revision ?? 0
    const blob=new Blob([new Uint8Array(8)],{type:'image/webp'})
    await saveDraft({key,text,revision:revision+1},revision,{id,key,blob})
  }
  const callCleanup=(type,token,sender=panel)=>send({type,token},sender)
  await image('cleanup-retained','aa11.webp','- ![[aa11.webp]]')
  await image('cleanup-undo','aa12.webp')
  await send({type:'claimDraft',tabId:7,key:'cleanup-undo'},panel)
  await send({type:'releaseDraft',tabId:7,key:'cleanup-undo'},panel)
  await image('cleanup-free','aa13.webp')
  await image('cleanup-referenced-late','aa14.webp')
  await image('cleanup-opened-late','aa15.webp')
  const {data:preview}=await callCleanup('previewImageCleanup')
  assert.ok(preview.token)
  assert.ok(preview.count>=3)
  assert.ok(preview.bytes>=24)
  assert.equal((await imagesFor('cleanup-free')).length,1)
  assert.equal((await callCleanup('cleanUnusedImages',preview.token,{...panel,documentId:'other-panel'})).code,'command_failed')
  await saveDraft({key:'cleanup-referenced-late',revision:2,text:'- ![[aa14.webp]]'},1)
  await send({type:'claimDraft',tabId:7,key:'cleanup-opened-late'},panel)
  await image('cleanup-added-late','aa16.webp')
  const {data:result}=await callCleanup('cleanUnusedImages',preview.token)
  assert.ok(result.count>=1)
  assert.ok(result.bytes>=8)
  assert.equal((await imagesFor('cleanup-free')).length,0)
  assert.equal((await getDraft('cleanup-free')).text,'- 草稿')
  for(const key of ['retained','undo','referenced-late','opened-late','added-late']){
    assert.equal((await imagesFor('cleanup-'+key)).length,1)
  }
  assert.equal((await callCleanup('cleanUnusedImages',preview.token)).code,'command_failed')
})
