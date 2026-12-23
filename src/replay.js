import { videoIdentity } from './domain.js'

const lifetime=45000

function sourceUrl(value){
  try{
    const url=new URL(value)
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null
  }catch{return null}
}

export function matchesSource(url,draft){
  const candidate=sourceUrl(url)
  const saved=sourceUrl(draft.url)
  if(!candidate||!saved)return false
  const known=videoIdentity(candidate.href,null,'')
  if(known)return known.key===draft.key
  candidate.hash=''
  saved.hash=''
  return candidate.href===saved.href
}

export async function replay(message,sender,origin,media,getDraft){
  const tab=await chrome.tabs.get(origin)
  const field='capture-replay-'+tab.windowId
  const previous=(await chrome.storage.session.get(field))[field]
  const ownsRequest=!!previous && !!sender.documentId && previous.document===sender.documentId && previous.request===message.request
  const clear=()=>chrome.storage.session.remove(field)
  if(message.type==='cancelReplay'){
    if(ownsRequest)await clear()
    return null
  }

  if(message.type==='beginReplay'){
    if(!sender.documentId||typeof message.request!=='string'||message.request.length>80 ||
      (message.ms!=null && (!Number.isSafeInteger(message.ms)||message.ms<0)))throw Error('无效的跳转请求。')
    const draft=await getDraft(message.key)
    if(!draft||!sourceUrl(draft.url))throw Error('草稿没有可打开的视频来源。')
    const tabs=(await chrome.tabs.query({windowId:tab.windowId}))
      .sort((a,b)=>Number(b.active)-Number(a.active)||(b.lastAccessed ?? 0)-(a.lastAccessed ?? 0))
    const candidates=tabs.filter(candidate=>Number.isInteger(candidate.id))
    const probes=await Promise.all(candidates.map(candidate=>media(candidate.id,'probe',{key:draft.key}).catch(()=>null)))
    let target=candidates.find((_,i)=>probes[i]?.identity.key===draft.key)
      ?? candidates.find(candidate=>matchesSource(candidate.pendingUrl ?? candidate.url,draft))
    if(!target && previous?.key===draft.key && previous.expires>Date.now()){
      target=await chrome.tabs.get(previous.target).catch(()=>null)
      if(target?.url && !matchesSource(target.url,draft))target=null
    }
    if(!target)target=await chrome.tabs.create({windowId:tab.windowId,url:draft.url})
    if(!Number.isInteger(target.id))throw Error('视频标签页未能打开。')
    await chrome.storage.session.set({[field]:{
      document:sender.documentId,request:message.request,key:draft.key,target:target.id,ms:message.ms,
      expires:Date.now()+lifetime
    }})
    if(!target.active)await chrome.tabs.update(target.id,{active:true})
    return {state:'waiting'}
  }

  if(!ownsRequest)throw Error('跳转已取消，请重新点击时间戳。')
  if(previous.expires<Date.now()){
    await clear()
    throw Error('等待视频就绪超时。请检查视频、登录状态或扩展授权后重试。')
  }
  const target=await chrome.tabs.get(previous.target).catch(()=>null)
  if(!target || target.windowId!==tab.windowId || !target.active){
    await clear()
    throw Error('目标标签页已关闭或已切换。请重新点击时间戳。')
  }
  try{
    await media(target.id,'probe',{key:previous.key})
  }catch(error){
    const draft=await getDraft(previous.key)
    if(target.url && draft && !matchesSource(target.url,draft)){
      await clear()
      throw Error('网页已离开对应视频。请返回视频后重试。')
    }
    if(error.code==='protected_video'){await clear();throw error}
    return {state:target.status==='loading'||error.code==='video_not_ready'||error.code==='target_changed'?'waiting':'activate'}
  }
  await clear()
  const result=previous.ms==null?null:await media(target.id,'seek',{key:previous.key,ms:previous.ms})
  if(result?.identity.key && result.identity.key!==previous.key)throw Error('定位期间视频已切换。')
  return {state:'ready',tabId:target.id,playing:result?.playing,ms:result?.ms}
}
