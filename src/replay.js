import { videoIdentity } from './domain.js'

const lifetime=45000

function sourceUrl(value){
  try{
    const url=new URL(value)
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null
  }catch{return null}
}

export const kmVideoOrigins=['pan.baidu.com','yun.baidu.com','www.youtube.com','m.youtube.com','www.bilibili.com','m.bilibili.com'].map(host=>'https://'+host+'/*')

export function optionalVideoOrigin(value){
  const url=sourceUrl(value)
  const origin=url?.origin+'/*'
  return kmVideoOrigins.includes(origin) ? origin : null
}

export function matchesSource(url,draft){
  const candidate=sourceUrl(url)
  const saved=sourceUrl(draft.url)
  if(!candidate||!saved)return false
  const known=videoIdentity(candidate.href,null,'')
  if(known)return known.key===(draft.legacyVideoKey ?? draft.key)
  candidate.hash=''
  saved.hash=''
  return candidate.href===saved.href
}

export async function replay(message,sender,origin,media,getDraft,inject){
  const windowId=Number.isInteger(origin)
    ? (await chrome.tabs.get(origin)).windowId
    : message.windowId
  if(!Number.isInteger(windowId)||windowId<0)throw Error('找不到当前浏览器窗口。')
  const field='capture-replay-'+windowId
  const previous=(await chrome.storage.session.get(field))[field]
  const ownsRequest=!!previous && !!sender.documentId && previous.library===message.libraryId && previous.document===sender.documentId && previous.request===message.request
  const clear=()=>chrome.storage.session.remove(field)
  if(message.type==='cancelReplay'){
    if(ownsRequest)await chrome.storage.session.set({[field]:{...previous,request:null}})
    return null
  }

  if(message.type==='beginReplay'){
    if(!sender.documentId||typeof message.request!=='string'||message.request.length>80 ||
      (message.ms!=null && (!Number.isSafeInteger(message.ms)||message.ms<0)))throw Error('无效的跳转请求。')
    const draft=await getDraft(message.key)
    if(!draft||!sourceUrl(draft.url))throw Error('草稿没有可打开的视频来源。')
    const tabs=(await chrome.tabs.query({windowId}))
      .sort((a,b)=>Number(b.active)-Number(a.active)||(b.lastAccessed ?? 0)-(a.lastAccessed ?? 0))
    const candidates=tabs.filter(candidate=>Number.isInteger(candidate.id))
    const probes=await Promise.all(candidates.map(candidate=>media(candidate.id,'probe',{key:draft.key}).catch(()=>null)))
    let target=candidates.find((_,i)=>probes[i]?.identity.key===draft.key)
      ?? candidates.find(candidate=>matchesSource(candidate.pendingUrl ?? candidate.url,draft))
    if(!target && previous?.key===draft.key && previous.library===message.libraryId && previous.document===sender.documentId && previous.reuseUntil>Date.now()){
      target=await chrome.tabs.get(previous.target).catch(()=>null)
      if(target && (target.windowId!==windowId || (target.url && !matchesSource(target.url,draft))))target=null
    }
    if(!target)target=await chrome.tabs.create({windowId,url:draft.url})
    if(!Number.isInteger(target.id))throw Error('视频标签页未能打开。')
    await chrome.storage.session.set({[field]:{
      document:sender.documentId,library:message.libraryId,request:message.request,key:draft.key,target:target.id,ms:message.ms,
      expires:Date.now()+lifetime,reuseUntil:Date.now()+5*60*1000
    }})
    if(!target.active)await chrome.tabs.update(target.id,{active:true})
    return {state:'waiting'}
  }

  if(!ownsRequest)throw Error('跳转已取消，请重新点击时间戳。')
  if(previous.expires<Date.now()){
    throw Error('等待视频就绪超时。请检查播放器或登录状态后重试。')
  }
  const target=await chrome.tabs.get(previous.target).catch(()=>null)
  if(!target || target.windowId!==windowId || !target.active){
    await clear()
    throw Error('目标标签页已关闭或已切换。请重新点击时间戳。')
  }
  const draft=await getDraft(previous.key)
  if(!draft || (target.url && !matchesSource(target.url,draft))){
    await clear()
    throw Error('网页已离开对应视频。请返回视频后重试。')
  }
  const permission=optionalVideoOrigin(target.url ?? draft.url)
  try{
    try {
      await media(target.id,'probe',{key:previous.key})
    } catch(error) {
      if(error.code!=='receiver_missing' || !inject || target.status==='loading')throw error
      if(!permission || !await chrome.permissions.contains({origins:[permission]}))throw error
      await inject(target.id)
      await media(target.id,'probe',{key:previous.key})
    }
  }catch(error){
    if(target.status==='loading' || ['video_not_ready','target_changed'].includes(error.code))return {state:'waiting'}
    if(error.code==='receiver_missing'){
      const granted=permission && inject && await chrome.permissions.contains({origins:[permission]})
      if(!granted)return {state:'activate',origin:permission}
    }
    await clear()
    if(error.code)throw error
    throw Error('视频脚本未能连接。请重新打开目标视频后重试。',{cause:error})
  }
  const current=await chrome.tabs.get(target.id).catch(()=>null)
  if(!current?.active || current.windowId!==windowId || (current.url && !matchesSource(current.url,draft))){
    await clear()
    throw Error('目标视频已切换，请重新点击时间戳。')
  }
  await clear()
  const result=previous.ms==null?null:await media(target.id,'seek',{key:previous.key,ms:previous.ms})
  if(result?.identity.key && result.identity.key!==previous.key)throw Error('定位期间视频已切换。')
  return {state:'ready',tabId:target.id,playing:result?.playing,ms:result?.ms}
}
