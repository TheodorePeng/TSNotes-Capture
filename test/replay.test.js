import test from 'node:test'
import assert from 'node:assert/strict'
import { matchesSource,optionalVideoOrigin,replay } from '../src/replay.js'

const A={key:'baidupan:path:/A.mp4',url:'https://pan.baidu.com/pfile/video?path=%2FA.mp4'}
const B={key:'baidupan:path:/B.mp4',url:'https://pan.baidu.com/pfile/video?path=%2FB.mp4'}
const sender={documentId:'sidebar'}

function fixture({open=false}={}){
  const values=new Map()
  const tabs=[{id:1,windowId:3,active:true,url:A.url}]
  if(open)tabs.push({id:2,windowId:3,active:false,url:B.url})
  let opened=0,ready=open,granted=false,installations=0
  const seek=[]
  globalThis.chrome={
    permissions:{async contains(){return granted}},
    storage:{session:{
      async get(key){return {[key]:values.get(key)}},
      async set(items){for(const [key,value] of Object.entries(items))values.set(key,value)},
      async remove(key){values.delete(key)}
    }},
    tabs:{
      async get(id){return tabs.find(tab=>tab.id===id) ?? Promise.reject(Error('closed'))},
      async query(){return [...tabs]},
      async create({url,windowId}){opened++; const tab={url,windowId,id:2,active:false};tabs.push(tab);return tab},
      async update(id){for(const tab of tabs)tab.active=tab.id===id}
    }
  }
  const getDraft=async key=>[A,B].find(draft=>draft.key===key)
  const media=async (id,action,{key,ms})=>{
    if(id===2 && !ready)throw Object.assign(Error('no receiver'),{code:'receiver_missing'})
    const identity=id===1?A:B
    if(key!==identity.key)throw Object.assign(Error('wrong video'),{code:'target_changed'})
    if(action==='seek')seek.push({id,ms})
    return {identity,ms,playing:true}
  }
  const inject=async id=>{assert.equal(id,2);installations++;ready=true}
  return {
    run:(type,request,ms,libraryId='library-a')=>replay(
      {type,request,ms,key:B.key,windowId:3,libraryId},sender,undefined,media,getDraft,inject
    ),
    seek,tabs,count:()=>opened,ready:()=>{ready=true},grant:()=>{granted=true},
    installations:()=>installations
  }
}

test('replay matches source identities, including Bilibili parts and Baidu paths',()=>{
  assert.ok(matchesSource(B.url+'&from=recommend',B))
  assert.ok(!matchesSource(A.url,B))
  const part={url:'https://www.bilibili.com/video/BV1cS4y1A7p2/?p=2',key:'bilibili:BV1cS4y1A7p2:2'}
  assert.ok(!matchesSource('https://www.bilibili.com/video/BV1cS4y1A7p2/',part))
  assert.ok(!matchesSource('javascript:void(0)',B))
})

test('replay reuses a verified tab and seeks only the newest request',async()=>{
  const f=fixture({open:true})
  await f.run('beginReplay','old',1000)
  await f.run('beginReplay','new',2000)
  await assert.rejects(f.run('checkReplay','old'),/取消/)
  assert.deepEqual(await f.run('checkReplay','new'),{state:'ready',tabId:2,playing:true,ms:2000})
  assert.deepEqual(f.seek,[{id:2,ms:2000}])
  assert.equal(f.count(),0)
})

test('new tab waits for activation, is reused during retry and cancels without a late seek',async()=>{
  const f=fixture()
  await f.run('beginReplay','one',1000)
  assert.deepEqual(await f.run('checkReplay','one'),{state:'activate',origin:'https://pan.baidu.com/*'})
  await f.run('beginReplay','two',2000)
  assert.equal(f.count(),1)
  await f.run('cancelReplay','two')
  f.ready()
  await assert.rejects(f.run('checkReplay','two'),/取消/)
  assert.equal(f.seek.length,0)
})

test('site authorization resumes a pending jump without opening the original tab again',async()=>{
  const f=fixture()
  await f.run('beginReplay','one',1615000)
  assert.equal(f.count(),1)
  assert.equal(f.tabs[0].url,A.url)
  assert.deepEqual(await f.run('checkReplay','one'),{state:'activate',origin:'https://pan.baidu.com/*'})
  assert.equal(f.installations(),0)
  f.tabs.shift()
  f.grant()
  assert.equal((await f.run('checkReplay','one')).state,'ready')
  assert.equal(f.installations(),1)
  assert.deepEqual(f.seek,[{id:2,ms:1615000}])
})

test('changing libraries or leaving the target prevents a pending seek',async()=>{
  const f=fixture({open:true})
  await f.run('beginReplay','one',1615000)
  await assert.rejects(f.run('checkReplay','one',null,'library-b'),/取消/)
  f.tabs[1].active=false
  await assert.rejects(f.run('checkReplay','one'),/已关闭或已切换/)
  assert.equal(f.seek.length,0)
})

test('optional access is limited to supported HTTPS hosts',()=>{
  assert.equal(optionalVideoOrigin(B.url),'https://pan.baidu.com/*')
  assert.equal(optionalVideoOrigin('https://pan.baidu.com.example.com/video'),null)
  assert.equal(optionalVideoOrigin('http://pan.baidu.com/video'),null)
})

test('opening the video alone preserves the playback position',async()=>{
  const f=fixture({open:true})
  await f.run('beginReplay','open')
  assert.equal((await f.run('checkReplay','open')).state,'ready')
  assert.deepEqual(f.seek,[])
  assert.equal(f.count(),0)
})
