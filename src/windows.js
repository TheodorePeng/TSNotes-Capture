const mountKey = id => 'float-mount-' + id
const ownerKey = key => 'draft-owner-' + key
const handoffKey = id => 'view-handoff-' + id
const undoDraftsKey = 'undo-protected-drafts'

async function read(key) {
  return (await chrome.storage.session.get(key))[key]
}
async function write(key,value) {
  await chrome.storage.session.set({[key]:value})
}

export function isFrame(sender) {
  return Number.isInteger(sender.tab?.id) && sender.frameId > 0
}

export async function authenticateFrame(sender,token) {
  const id=sender.tab.id
  const mount=await read(mountKey(id))
  if(!mount || !sender.documentId || mount.token!==token || mount.document || mount.expires<Date.now()){
    throw Error('浮窗授权无效，请从侧栏重新打开。')
  }
  await write(mountKey(id),{...mount,token:null,document:sender.documentId})
  return {tabId:id}
}

export async function isAuthorizedFrame(sender) {
  return !!sender.documentId && (await read(mountKey(sender.tab.id)))?.document===sender.documentId
}

export async function openFloat(id,sender,message,media) {
  if(isFrame(sender))throw Error('当前已是浮窗。')
  const token=crypto.randomUUID()
  const bounds=(await chrome.storage.local.get('floatBounds')).floatBounds
  await write(mountKey(id),{token,expires:Date.now()+10000,key:message.key})
  await write(handoffKey(id),{source:sender.documentId,target:'float',key:message.key,state:message.state,expires:Date.now()+10000})
  try {
    await media(id,'openFloat',{key:message.key,token,bounds})
  }catch(error){
    await chrome.storage.session.remove([mountKey(id),handoffKey(id)])
    throw error
  }
  return true
}

export async function openSide(id,sender,message) {
  await write(handoffKey(id),{source:sender.documentId,target:'sidebar',key:message.key,state:message.state,expires:Date.now()+10000})
  chrome.runtime.sendMessage({type:'viewRequested',tabId:id,target:'sidebar'}).catch(()=>{})
  return true
}

export async function undoProtectedDrafts() {
  return new Set(await read(undoDraftsKey) ?? [])
}

export async function claimDraft(id,sender,key,takeover=false) {
  // A closed or inactive editor can still have an undo snapshot in this
  // browser session. An expired or released lease does not clear its history.
  const protectedDrafts=await undoProtectedDrafts()
  if(!protectedDrafts.has(key)){
    protectedDrafts.add(key)
    await write(undoDraftsKey,[...protectedDrafts])
  }
  const field=ownerKey(key)
  const current=await read(field)
  const pending=await read(handoffKey(id))
  const target=isFrame(sender)?'float':'sidebar'
  const transfer=pending?.target===target && pending.key===key && pending.expires>Date.now()
    && (!current || pending.source===current.document)
  const occupied=current && current.document!==sender.documentId && current.expires>Date.now()
  if(occupied && !transfer && (!takeover || current.dirty))return {writable:false}
  await write(field,{document:sender.documentId,tabId:id,expires:Date.now()+12000,dirty:false,sourceMode:transfer && pending.state?.sourceMode===true})
  if(transfer){
    await chrome.storage.session.remove(handoffKey(id))
    chrome.runtime.sendMessage({type:'viewTransferred',tabId:id,key,target,source:pending.source}).catch(()=>{})
  }
  return {writable:true,state:transfer?pending.state:undefined}
}

export async function ownsDraft(sender,key,dirty,sourceMode) {
  const field=ownerKey(key)
  const owner=await read(field)
  if(!owner || owner.document!==sender.documentId)return false
  await write(field,{...owner,expires:Date.now()+12000,dirty:typeof dirty==='boolean'?dirty:owner.dirty,sourceMode:sourceMode ?? owner.sourceMode ?? false})
  return true
}

export async function releaseDraft(sender,key) {
  const field=ownerKey(key)
  if((await read(field))?.document===sender.documentId)await chrome.storage.session.remove(field)
}

export async function forgetFloat(id) {
  await chrome.storage.session.remove([mountKey(id),handoffKey(id)])
}

export async function sourceEditing(key) {
  return (await read(ownerKey(key)))?.sourceMode === true
}
