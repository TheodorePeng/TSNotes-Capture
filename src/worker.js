import { replay } from './replay.js'
import { authenticateFrame, claimDraft, forgetFloat, isAuthorizedFrame, isFrame, openFloat, openSide, ownsDraft, releaseDraft, sourceEditing, undoProtectedDrafts } from './windows.js'
import { captureEdit } from './domain.js'
import { getDraft,saveDraft,imagesFor,imageFor,imageKeysFor,listDrafts,removeDraft,unreferencedImages } from './store.js'
import { CommandError, externalActions } from './bridge.js'

const actions = ['insertTimestamp','captureScreenshot','newBulletWithTimestamp','newBulletWithScreenshot','togglePlayback']
const contexts = new Map()
const viewActions = ['claimDraft','releaseDraft','renewDraft','getDraft','listDrafts','imagesFor','imageKeysFor',
  'saveDraft','removeDraft','previewImageCleanup','cleanUnusedImages','openFloat','closeFloat','openSide','claimFloat','pasteImage','floatTitle']
let queue=Promise.resolve()
const keyFor=id=>'capture-session-'+id

const cleanupPreviews = new Map()

async function imageCleanup(message,sender) {
  if(!sender.documentId)throw Error('无法识别草稿索引窗口。')
  const now=Date.now()
  for(const [document,preview] of cleanupPreviews){
    if(preview.expires<=now)cleanupPreviews.delete(document)
  }
  if(message.type==='previewImageCleanup'){
    cleanupPreviews.delete(sender.documentId)
    const {ids,bytes}=await unreferencedImages(await undoProtectedDrafts())
    const token=ids.length ? crypto.randomUUID() : null
    if(token)cleanupPreviews.set(sender.documentId,{token,ids,expires:Date.now()+120000})
    return {token,count:ids.length,bytes}
  }
  const preview=cleanupPreviews.get(sender.documentId)
  if(!preview || preview.token!==message.token)throw Error('清理预览已失效，请重新扫描。')
  cleanupPreviews.delete(sender.documentId)
  const {ids,bytes}=await unreferencedImages(await undoProtectedDrafts(),new Set(preview.ids))
  return {count:ids.length,bytes}
}

async function media(tabId,action,parameters={}) {
  let reply
  try {
    reply=await chrome.tabs.sendMessage(tabId,{type:'media',action,...parameters},{frameId:0})
  } catch(error) {
    if(/Receiving end does not exist/i.test(error.message)){
      throw new CommandError('receiver_missing','视频页脚本尚未连接。')
    }
    throw error
  }
  if (!reply || reply.error) throw new CommandError(reply?.code ?? 'extension_unavailable',reply?.error || '视频页未响应。')
  return reply.data
}

async function inject(tabId) {
  await chrome.scripting.executeScript({target:{tabId},files:['media.js']})
}
chrome.action.onClicked.addListener(tab=>{
  if (tab.id==null) return
  chrome.sidePanel.open({tabId:tab.id}).catch(()=>{})
  inject(tab.id)
    .then(()=>chrome.runtime.sendMessage({type:'captureMediaChanged',tabId:tab.id}))
    .catch(()=>{})
})
function endSession(tabId, preserveDisabled=false) {
  const field=keyFor(tabId)
  contexts.delete(tabId)
  queue=queue.catch(()=>{}).then(async()=>{
    const session=(await chrome.storage.session.get(field))[field]
    if(!preserveDisabled || !session?.disabled)await chrome.storage.session.remove(field)
  })
  void forgetFloat(tabId)
}
chrome.tabs.onRemoved.addListener(id=>endSession(id))
chrome.tabs.onUpdated.addListener((id,change)=>{if(change.status==='loading')endSession(id,true)})

async function run(message,sender) {
  const external=message.type==='external'
  if(message.type==='floatBounds'){
    const bounds=message.bounds
    if(sender.id===chrome.runtime.id && sender.frameId===0 && sender.tab && bounds &&
       ['x','y','w','h'].every(key=>Number.isFinite(bounds[key]) && Math.abs(bounds[key])<10000)){
      await chrome.storage.local.set({floatBounds:bounds})
    }
    return true
  }
  if (!external && sender.url!==chrome.runtime.getURL('panel.html')) throw Error('无效命令来源。')
  const embedded=isFrame(sender)
  // Some Chromium side-panel implementations omit documentId for trusted
  // extension pages. Use the panel's per-instance ID only for that surface.
  if(!external && !embedded && !sender.documentId && /^[a-f\d-]{36}$/i.test(message.clientId ?? '')){
    sender={...sender,documentId:message.clientId}
  }
  if(!external && embedded){
    if(message.type==='claimFloat')return authenticateFrame(sender,message.token)
    if(!await isAuthorizedFrame(sender))throw Error('浮窗未获授权。')
  }
  const id=external || embedded ? sender.tab?.id : message.tabId
  if(message.type==='previewImageCleanup' || message.type==='cleanUnusedImages')return imageCleanup(message,sender)
  if(message.type==='listDrafts')return listDrafts()
  if(message.type==='getDraft')return (await getDraft(message.key)) ?? null
  if(message.type==='imageKeysFor')return imageKeysFor(message.key)
  if(message.type==='imagesFor'){
    let images
    if(message.ids==null)images=await imagesFor(message.key)
    else{
      if(!Array.isArray(message.ids)||message.ids.length>20||
        !message.ids.every(id=>typeof id==='string'&&/^[a-f\d-]+\.webp$/i.test(id)))throw Error('无效的附件请求。')
      images=(await Promise.all([...new Set(message.ids)].map(imageFor))).filter(image=>image?.key===message.key)
    }
    return Promise.all(images.map(async image=>{
      const bytes=new Uint8Array(await image.blob.arrayBuffer())
      let binary=''
      for(let start=0;start<bytes.length;start+=16384)binary+=String.fromCharCode(...bytes.subarray(start,start+16384))
      return {id:image.id,key:image.key,ms:image.ms,mime:image.blob.type,base64:btoa(binary)}
    }))
  }
  if (!Number.isInteger(id)) throw Error('缺少视频标签页。')
  if(message.type==='claimDraft')return claimDraft(id,sender,message.key,message.takeover)
  if(message.type==='renewDraft')return ownsDraft(sender,message.key,message.dirty)
  if(message.type==='releaseDraft'){await releaseDraft(sender,message.key);return true}
  if(message.type==='saveDraft' || message.type==='removeDraft'){
    if(!await ownsDraft(sender,message.key))throw Error('当前窗口没有此草稿的编辑权。')
    if(message.type==='removeDraft'){await removeDraft(message.key,message.revision);return true}
    await saveDraft(message.draft,message.revision)
    return true
  }
  if(message.type==='pasteImage'){
    if(!await ownsDraft(sender,message.key))throw Error('当前窗口没有此草稿的编辑权。')
    if(typeof message.image!=='string'||!/^data:image\/webp;base64,[a-z0-9+/=]+$/i.test(message.image)||message.image.length>4000000)throw Error('图片格式或大小不受支持。')
    const saved=await getDraft(message.key)
    const revision=saved?.revision ?? 0
    if(revision!==message.revision)throw Error('草稿已变化，请重新粘贴图片。')
    const identity=saved ?? (await media(id,'probe',{key:message.key})).identity
    const attachment={id:crypto.randomUUID()+'.webp',key:message.key,blob:await (await fetch(message.image)).blob(),ms:null}
    const update=captureEdit(saved?.text ?? '',message.position,'pasteImage',null,attachment.id)
    const draft={...identity,text:update.text,revision:revision+1,updated:Date.now()}
    await saveDraft(draft,revision,attachment)
    chrome.runtime.sendMessage({type:'draftChanged',tabId:id,key:message.key,cursor:update.cursor,revision:draft.revision,imageId:attachment.id}).catch(()=>{})
    return true
  }
  if(message.type==='openFloat' || message.type==='openSide'){
    if(!await ownsDraft(sender,message.key))throw Error('请先取得编辑权。')
    return message.type==='openFloat' ? openFloat(id,sender,message,media) : openSide(id,sender,message)
  }
  if(message.type==='floatTitle'){
    if(!embedded || typeof message.title!=='string')throw Error('无效浮窗标题。')
    return media(id,'floatTitle',{title:message.title.slice(0,1000)})
  }
  if(message.type==='closeFloat'){
    await media(id,'closeFloat').catch(()=>{})
    await forgetFloat(id)
    return true
  }
  if (message.type==='context') {
    if(!await ownsDraft(sender,message.context.key,message.context.dirty,message.context.sourceMode))return false
    contexts.set(id,message.context)
    return true
  }
  if (message.type==='clearContext') { contexts.delete(id); return true }
  if(['beginReplay','checkReplay','cancelReplay'].includes(message.type))return replay(message,sender,id,media,getDraft)
  if(message.type==='stageReplayHandoff'){
    if(!embedded||!await ownsDraft(sender,message.key))throw Error('请先取得编辑权。')
    const origin=await chrome.tabs.get(id)
    const target=await chrome.tabs.get(message.target)
    if(!target.active||target.windowId!==origin.windowId)throw Error('目标标签页已切换。')
    await media(target.id,'probe',{key:message.key})
    return openSide(target.id,sender,message)
  }
  if (message.type==='probe') {
    try{return await media(id,'probe',{identityOnly:true})}
    catch(error){
      if(error.code!=='receiver_missing' || !message.recover || embedded)throw error
      try{await inject(id)}
      catch(error){
        if(/Cannot access|permission|not allowed/i.test(error.message)){
          throw new CommandError('access_required','请点击浏览器工具栏的 TSNotes Capture 图标。')
        }
        throw error
      }
      return media(id,'probe',{identityOnly:true})
    }
  }
  if(message.type==='sampleTime'){
    if(!await ownsDraft(sender,message.key))throw Error('当前窗口没有此草稿的编辑权。')
    return media(id,'probe',{key:message.key})
  }
  if (message.type==='arm') {
    if(!message.automatic)await inject(id)
    const {identity}=await media(id,'probe',{key:message.key,identityOnly:true})
    const field=keyFor(id)
    const previous=(await chrome.storage.session.get(field))[field]
    if(!message.automatic || previous?.key!==identity.key){
      if(!message.automatic || !previous?.disabled)await chrome.storage.session.set({[field]:{key:identity.key,requests:[],last:0}})
    }
    return identity
  }
  if (message.type==='disarm') {
    await chrome.storage.session.set({[keyFor(id)]:{disabled:true}})
    return true
  }
  if (message.type==='seek'||message.type==='step') return media(id,message.type,{key:message.key,ms:message.ms})
  if (!(external ? externalActions : actions).includes(message.action)) throw new CommandError('unsupported_action','不支持此命令。')
  let context=contexts.get(id)
  let targetKey=message.key
  if (external) {
    const tab=await chrome.tabs.get(id)
    const win=await chrome.windows.get(tab.windowId)
    const field=keyFor(id)
    const session=(await chrome.storage.session.get(field))[field]
    if(sender.frameId!==0 || !tab.active)throw new CommandError('inactive_tab','命令没有命中活动的视频标签页。')
    if(!win.focused)throw new CommandError('unfocused_window','视频标签页所在窗口不在前台。')
    if(!session || session.disabled)throw new CommandError('not_enabled','此视频尚未启用 KM 采集。')
    if(message.action==='status'){
      await media(id,'probe',{key:session.key,expectedUrl:message.expectedUrl})
      return true
    }
    if(message.action!=='togglePlayback' && await sourceEditing(session.key)){
      throw new CommandError('draft_busy','请返回笔记模式后再采集。')
    }
    if(session.requests.includes(message.id))throw new CommandError('duplicate_request','此请求已处理。')
    if(Date.now()-session.last<350)throw new CommandError('rate_limited','命令过于频繁。')
    if(context?.dirty)throw new CommandError('draft_busy','编辑内容正在保存，稍后重试。')
    await chrome.storage.session.set({[field]:{...session,last:Date.now(),requests:[...session.requests.slice(-49),message.id]}})
    targetKey=session.key
  } else {
    if(!await ownsDraft(sender,message.key))throw Error('当前窗口没有此草稿的编辑权。')
    context=message.context ?? context
  }
  const pause=message.pause==='always' || (message.pause!=='never' && !!context?.focused)
  const {identity,ms,image}=await media(id,message.action,{key:targetKey,pause,expectedUrl:external?message.expectedUrl:undefined})
  if(message.action==='togglePlayback')return true
  const saved=await getDraft(identity.key)
  if(!external && !await ownsDraft(sender,targetKey))throw Error('编辑窗口已切换。')
  const revision=saved?.revision ?? 0
  if (context?.key===identity.key && context.revision!==revision) throw new CommandError('draft_busy','编辑内容正在保存，稍后重试。')
  const position=context?.key===identity.key ? context.position : null
  const attachment=image ? {id:crypto.randomUUID()+'.webp',key:identity.key,blob:await (await fetch(image)).blob(),ms} : undefined
  const update=captureEdit(saved?.text ?? '',position,message.action,ms,attachment?.id)
  const draft={...identity,text:update.text,updated:Date.now(),revision:revision+1}
  await saveDraft(draft,revision,attachment)
  contexts.set(id,{key:identity.key,revision:draft.revision,position:update.cursor,focused:!!context?.focused})
  const result={key:identity.key,cursor:update.cursor,tabId:id,revision:draft.revision,imageId:attachment?.id}
  chrome.runtime.sendMessage({type:'draftChanged',...result}).catch(()=>{})
  return result
}
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if(message?.type==='captureMediaChanged'){
    if(sender.id===chrome.runtime.id && sender.frameId===0 && Number.isInteger(sender.tab?.id)){
      void chrome.runtime.sendMessage({type:'captureMediaChanged',tabId:sender.tab.id}).catch(()=>{})
    }
    return
  }
  if (!['probe','arm','disarm','context','clearContext','command','external','seek','step','floatBounds','sampleTime','beginReplay','checkReplay','cancelReplay','stageReplayHandoff',...viewActions].includes(message?.type)) return
  // Chrome requires the originating click's activation for the native side panel.
  const sideOpen=message.type==='openSide' && isFrame(sender) && sender.url===chrome.runtime.getURL('panel.html')
    ? chrome.sidePanel.open({tabId:sender.tab.id}).then(()=>null,error=>error)
    : null
  const job=queue.then(async()=>{
    const error=sideOpen && await sideOpen
    if(error)throw error
    return run(message,sender)
  })
  queue=job.catch(()=>{})
  job.then(data=>reply({data,code:message.action==='status'?'ready':message.action==='togglePlayback'?'completed':'saved'}),error=>reply({error:error.message,code:error.code ?? 'command_failed'}))
  return true
})
