import { CommandError } from './bridge.js'

export const sharedLibrary = typeof TSNOTES_SHARED_LIBRARY !== 'undefined' && TSNOTES_SHARED_LIBRARY
const hostName = 'com.peng.tsnotes_capture'
let connection
let requestId = 0
let configured
let lease = null
let opening
export const editorClaims = new Map()

function connect(temporary=false){
  if(!temporary && connection)return connection
  const port=chrome.runtime.connectNative(hostName)
  const pending=new Map()
  const session={port,pending}
  if(!temporary)connection=session
  port.onMessage.addListener(message=>{
    const request=pending.get(message?.id)
    if(!request)return
    if(message.part!==request.parts.length || typeof message.chunk!=='string'){
      pending.delete(message.id)
      request.reject(Error('本地程序返回了无效数据。'))
      return
    }
    request.parts.push(message.chunk)
    if(!message.last)return
    pending.delete(message.id)
    try{
      const reply=JSON.parse(request.parts.join(''))
      if(!reply.ok)throw new CommandError(reply.code ?? 'library_failed',reply.error || '资料库操作失败。')
      request.resolve(reply.value)
    }catch(error){request.reject(error)}
  })
  port.onDisconnect.addListener(()=>{
    const reason=chrome.runtime.lastError?.message
    if(connection===session){
      connection=undefined
      opening=undefined
      lease=null
    }
    for(const request of pending.values()){
      request.reject(new CommandError('library_disconnected','无法连接资料库本地程序。'+(reason?' '+reason:'')))
    }
    pending.clear()
  })
  return session
}

function send(session,op,parameters={},timeout=20000){
  return new Promise((resolve,reject)=>{
    const id=++requestId
    const timer=setTimeout(()=>{
      session.pending.delete(id)
      if(connection===session)disconnectLibrary()
      reject(new CommandError('library_disconnected','资料库操作超时。请重新打开侧栏并核对最后一次保存。'))
    },timeout)
    session.pending.set(id,{
      parts:[],
      resolve(value){clearTimeout(timer);resolve(value)},
      reject(error){clearTimeout(timer);reject(error)}
    })
    try{session.port.postMessage({id,op,...parameters})}
    catch(error){
      clearTimeout(timer)
      session.pending.delete(id)
      if(connection===session)disconnectLibrary()
      reject(error)
    }
  })
}

export function disconnectLibrary(){
  const session=connection
  if(!session)return
  connection=undefined
  opening=undefined
  lease=null
  session.port.disconnect()
  for(const request of session.pending.values())request.reject(Error('资料库连接已关闭。'))
  session.pending.clear()
}

export async function librarySettings(){
  configured ??= (await chrome.storage.local.get('sharedLibrary')).sharedLibrary
  return configured ?? null
}

export async function chooseLibraryFolder(){
  const session=connect(true)
  try{return await send(session,'chooseFolder',{},190000)}
  finally{session.port.disconnect()}
}

export async function requireLibraryContext(message){
  const settings=await librarySettings()
  if(!settings)throw new CommandError('library_required','请先设置共享资料库目录。')
  if(settings.id!==message.libraryId || settings.path!==message.libraryPath){
    throw new CommandError('library_changed','资料库已切换。请重新打开侧栏后再操作。')
  }
}

export async function configureLibrary(path){
  if(typeof path!=='string' || !path.startsWith('/') || path.length>4096)throw Error('请输入本地文件夹的绝对路径。')
  if(editorClaims.size)throw Error('请先在本浏览器的其他侧栏或浮窗中保存并释放编辑权。')
  disconnectLibrary()
  const session=connect()
  try{
    const value=await send(session,'open',{path,initialize:true})
    await chrome.storage.local.set({sharedLibrary:value})
    configured=value
    opening=Promise.resolve(session)
    return value
  }catch(error){
    if(connection===session)disconnectLibrary()
    throw error
  }
}

async function open(){
  const settings=await librarySettings()
  if(!settings)throw new CommandError('library_required','请先设置共享资料库目录。')
  if(!opening){
    const session=connect()
    opening=send(session,'open',{path:settings.path,libraryId:settings.id}).then(()=>session,error=>{
      if(connection===session)disconnectLibrary()
      throw error
    })
  }
  return opening
}

export async function acquireLibrary(){
  const session=await open()
  const result=await send(session,'acquire')
  if(connection!==session)throw Error('资料库连接发生变化。')
  lease=result.lease
  return result.writable
}

export async function releaseLibrary(){
  if(editorClaims.size || lease===null || !connection)return
  const session=connection
  const previous=lease
  lease=null
  try{await send(session,'release',{lease:previous})}
  catch(error){if(connection===session)disconnectLibrary();throw error}
}

export function ownsLibrary(){return lease!==null && !!connection}

function read(op,parameters){return open().then(session=>send(session,op,parameters))}
function write(op,parameters){
  if(!ownsLibrary())throw new CommandError('draft_busy','资料库未取得编辑权，请重新打开编辑器。')
  return send(connection,op,{...parameters,lease})
}

export async function attachmentPayload(image){
  const bytes=new Uint8Array(await image.blob.arrayBuffer())
  let binary=''
  for(let start=0;start<bytes.length;start+=16384)binary+=String.fromCharCode(...bytes.subarray(start,start+16384))
  return {id:image.id,key:image.key,ms:image.ms,mime:image.blob.type,base64:btoa(binary)}
}

export const diskStore={
  getDraft:key=>read('get',{key}),
  listDrafts:withCounts=>read('list',{withCounts}),
  imageKeysFor:key=>read('imageKeys',{key}),
  imagePayloads:(key,ids)=>read('images',{key,ids}),
  async saveDraft(draft,revision,image){
    const attachment=image ? await attachmentPayload(image) : undefined
    return write('save',{draft,revision,image:attachment})
  },
  removeDraft:(key,revision)=>write('remove',{key,revision}),
  unreferencedImages:(protectedKeys,confirmedIds)=>confirmedIds
    ? write('cleanup',{protected:[...protectedKeys],ids:[...confirmedIds]})
    : read('previewCleanup',{protected:[...protectedKeys]})
}
