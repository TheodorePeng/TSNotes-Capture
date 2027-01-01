import { kmSiteStates } from './km.js'
import { mountNoteNavigation } from './note-navigation.js'
import { Compartment,EditorState,Prec,StateEffect,Transaction } from '@codemirror/state'
import { EditorView,keymap,Decoration,WidgetType,ViewPlugin } from '@codemirror/view'
import { defaultKeymap,history,historyField,historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { foldService,codeFolding,foldCode,unfoldCode,foldAll,unfoldAll,foldedRanges,foldState } from '@codemirror/language'
import { makeExport } from './export.js'
import { bulletFor, indentation, outline, subtreeEnd } from './outline.js'
import { captionAt,captionTimestampChange,figureAt,remainingFigureParts,blankAfterFigure } from './figure.js'

import { convertSelection, pasteTimestampText, typedTimestamps } from './timestamp-editor.js'
import { sourceIssues } from './source-mode.js'
import { draftTitle, timestamp } from './domain.js'

const floating=window.parent!==window
const sharedLibrary = typeof TSNOTES_SHARED_LIBRARY !== 'undefined' && TSNOTES_SHARED_LIBRARY
let libraryConfig=null, editorPort, editorConnection
function connectEditor(){
  if(!sharedLibrary || editorConnection)return editorConnection
  const port=chrome.runtime.connect({name:'tsnotes-editor'})
  editorPort=port
  const pending=new Promise((resolve,reject)=>{
    port.onMessage.addListener(message=>{
      if(message?.ready)resolve()
      if(message?.type==='kmCapture'){
        const finish=(code,detail)=>port===editorPort && port.postMessage({
          type:'kmResult',requestId:message.requestId,code,message:detail
        })
        void command(message.action,message.target).then(
          ()=>finish('saved',message.action==='captureScreenshot'?'截图已保存。':'时间戳已保存。'),
          error=>finish(['library_disconnected','unknown'].includes(error.code)?'unknown':error.code ?? 'command_failed',
            ['library_disconnected','unknown'].includes(error.code)?'保存结果待确认，请查看当前笔记。':error.message)
        ).catch(()=>{})
      }
    })
    port.onDisconnect.addListener(()=>{
      if(editorPort===port){
        editorPort=undefined
        editorConnection=undefined
      }
      reject(Error('编辑窗口已断开，请重新打开侧栏。'))
    })
    port.postMessage({clientId})
  })
  editorConnection=pending
  return pending
}
const clientId=crypto.randomUUID()
let authorized=!floating
let hostTab
let writable=false
let transferring=false
const noteMode=new Compartment()
let sourceMode=false
let sourceFolds=[]
let sourceBaseline=[]
let sourceTogglePending=false
let noteExtensions
const sourceExtensions=EditorView.domEventHandlers({
  paste(event){
    if(event.clipboardData?.getData('text/plain'))return false
    if(![...event.clipboardData?.files ?? []].some(file=>file.type.startsWith('image/')))return false
    status('请返回笔记模式粘贴图片。')
    return true
  }
})
const stateFields={history:historyField,folds:foldState}

const element=id=>document.getElementById(id)
let statusTimer
const status=message=>{
  const notice=element('status')
  clearTimeout(statusTimer)
  notice.textContent=message
  notice.classList.toggle('quiet',!message || ['已保存','保存中','已恢复草稿','可开始记录'].includes(message))
  if(['已保存','已恢复草稿','可开始记录'].includes(message)){
    statusTimer=setTimeout(()=>{notice.textContent=''},1200)
  }else if(message && message!=='保存中'){
    statusTimer=setTimeout(()=>{notice.textContent=''},6500)
  }
}
let tabId, video, draft, editor, binding=0, offline=false, timer, navigation=0
let connectionReason=null
let saving=Promise.resolve()
let unsavedSince=0
const imageRefresh=StateEffect.define()
const assetUrls=new Map()
const unavailableImages=new Set()
let visibleImages=new Set(), imageBytes=0, imageTimer, loadingImages=false
let imageGeneration=0, imageIdleTimer
let editVersion=0
let lastPosition=null
let internal=false
let enteringPosition=null
let editConflict=false
let unmountNoteNavigation
let inheritedScroll
let floatingCollapsed=false
let pinned=false, replayRequest, readyRequest, replaying=false, handoffTab
let replayWindow, replayTime, replayOrigin
const editorSnapshots=new Map()

async function call(type,parameters={}) {
  if(sharedLibrary && type==='claimDraft')await connectEditor()
  const response=await chrome.runtime.sendMessage({type,tabId,clientId,libraryId:libraryConfig?.id,libraryPath:libraryConfig?.path,...parameters})
  if (!response || response.error) throw Object.assign(Error(response?.error || '当前标签页尚未激活。请点击该页工具栏的扩展图标。'),{code:response?.code})
  return response.data
}
const getDraft=key=>call('getDraft',{key})
const listDrafts=()=>call('listDrafts',{withCounts:true})
const removeDraft=(key,revision)=>call('removeDraft',{key,revision})
const saveDraft=(draft,revision)=>call('saveDraft',{key:draft.key,draft,revision})
async function imagesFor(key,ids){
  const images=await call('imagesFor',{key,ids})
  return images.map(({base64,...image})=>{
    const binary=atob(base64)
    const bytes=new Uint8Array(binary.length)
    for(let index=0;index<binary.length;index++)bytes[index]=binary.charCodeAt(index)
    return {...image,blob:new Blob([bytes],{type:image.mime})}
  })
}
function resetImages(){
  imageGeneration++
  clearTimeout(imageTimer)
  imageTimer=null
  for(const {url} of assetUrls.values())URL.revokeObjectURL(url)
  assetUrls.clear()
  unavailableImages.clear()
  visibleImages=new Set()
  imageBytes=0
}

function imagesVisible(){
  return !document.hidden && !floatingCollapsed && element('library').hidden
}

function updateImageVisibility(){
  clearTimeout(imageIdleTimer)
  if(imagesVisible()){
    editor?.dispatch({effects:imageRefresh.of(null)})
    return
  }
  if(!assetUrls.size && !loadingImages)return
  imageIdleTimer=setTimeout(()=>{
    if(!imagesVisible())resetImages()
  },15000)
}

function requestVisibleImages(ids){
  visibleImages=ids
  if(loadingImages || imageTimer || !ids.size || !imagesVisible())return
  if(![...ids].some(id=>!assetUrls.has(id)&&!unavailableImages.has(id)))return
  imageTimer=setTimeout(()=>{
    imageTimer=null
    void loadVisibleImages()
  },0)
}

async function loadVisibleImages(){
  if(!editor || !video || !imagesVisible())return
  const imageRequest=imageGeneration
  const view=editor
  const generation=binding
  const ids=[...visibleImages].filter(id=>!assetUrls.has(id)&&!unavailableImages.has(id)).slice(0,4)
  if(!ids.length)return
  loadingImages=true
  try{
    const images=await imagesFor(video.key,ids)
    if(view!==editor||generation!==binding||imageRequest!==imageGeneration)return
    const found=new Set()
    for(const image of images){
      found.add(image.id)
      assetUrls.set(image.id,{url:URL.createObjectURL(image.blob),size:image.blob.size})
      imageBytes+=image.blob.size
    }
    for(const id of ids)if(!found.has(id))unavailableImages.add(id)
    view.dispatch({effects:imageRefresh.of(null)})
    trimImages()
    if(!imagesVisible())updateImageVisibility()
  }catch(error){
    if(view===editor && imageRequest===imageGeneration){
      for(const id of ids)unavailableImages.add(id)
      view.dispatch({effects:imageRefresh.of(null)})
      report(error)
    }
  }finally{
    loadingImages=false
    requestVisibleImages(visibleImages)
  }
}

function trimImages(){
  for(const [id,asset] of assetUrls){
    if(imageBytes<=12*1024*1024 && assetUrls.size<=24)break
    if(visibleImages.has(id))continue
    assetUrls.delete(id)
    imageBytes-=asset.size
    URL.revokeObjectURL(asset.url)
  }
}

function rememberEditor(key){
  if(sharedLibrary)return
  editorSnapshots.delete(key)
  editorSnapshots.set(key,snapshotEditor())
  let bytes=0
  for(const [id,state] of [...editorSnapshots].reverse()){
    bytes+=JSON.stringify(state).length
    if(bytes>1024*1024)editorSnapshots.delete(id)
  }
  while(editorSnapshots.size>6)editorSnapshots.delete(editorSnapshots.keys().next().value)
}

function canConvert(view) {
  return !sourceMode && editor === view && writable && !transferring && !committingCapture && !editConflict && !view.composing && element('library').hidden
}

function setWritable(value) {
  if(writable!==value)publishedContext=null
  writable=value
  if(value && leaseTimer==null)leaseTimer=setInterval(()=>void renewEditLease().catch(report),4000)
  if(!value){
    clearInterval(leaseTimer)
    leaseTimer=undefined
  }
  document.body.classList.toggle('read-only',!value || transferring)
  element('takeover').hidden=value
  updateToolbar()
}
function updateLibraryBar(message){
  if(!sharedLibrary)return
  element('library-menu').hidden=false
  element('save-warning').hidden=!editConflict
  const lock=element('library-lock')
  lock.dataset.state=editConflict?'error':writable?'ready':'locked'
  lock.querySelector('use').setAttribute('href',writable&&!editConflict?'#icon-unlock':'#icon-lock')
  element('choose-library').hidden=!!libraryConfig || floating
  element('retry-library').hidden=!libraryConfig || !video || writable || !!editConflict
  element('retry-library-save').hidden=!libraryConfig || !editConflict || !editor
  element('release-library').hidden=!writable || !video
  element('shared-library-state').textContent=message ?? (!libraryConfig
    ? '设置共享资料库后即可记录。'
    : editConflict ? '有修改未确认保存。请保留窗口并重试。'
    : writable ? '共享资料库 · 可编辑'
    : video ? '共享资料库 · 只读' : '共享资料库已连接')
  lock.title=element('shared-library-state').textContent
  lock.setAttribute('aria-label',lock.title)
}

function updateToolbar(){
  updateLibraryBar()
  const inLibrary=!element('library').hidden
  element('video-state').hidden=inLibrary || !video
  document.body.classList.toggle('draft-index-open',inLibrary)
  element('clean-images').hidden=!inLibrary
  element('clean-images').disabled=sharedLibrary && !writable
  const canEdit=!!editor && writable && !transferring && !inLibrary
  for(const id of ['timestamp','shot','new-shot','new-shot-menu','switch-view']){
    element(id).disabled=!canEdit || offline
  }
  element('convert-time').disabled=!canEdit || editConflict
  for(const id of ['fold','fold-all','unfold','export','export-tsnotes']){
    element(id).disabled=inLibrary || !editor
  }
  element('takeover').disabled=!editor || !!editConflict
  const sourceButton=element('source-mode')
  sourceButton.disabled=inLibrary || !editor || transferring
  sourceButton.title=sourceMode ? '返回笔记' : '查看源码'
  sourceButton.setAttribute('aria-label',sourceButton.title)
  sourceButton.setAttribute('aria-pressed',String(sourceMode))
  document.body.classList.toggle('source-mode',sourceMode)
  updateConversionLabel()
}
function updateConversionLabel(){
  const button=element('convert-time')
  const label=editor?.state.selection.main.empty===false
    ? '转换选中内容的时间戳' : '转换整篇笔记的时间戳'
  if(button.title===label)return
  button.title=label
  button.setAttribute('aria-label',label)
}
function snapshotEditor(){
  const box=editor.scrollDOM.getBoundingClientRect()
  const head=editor.state.selection.main.head
  const caret=editor.coordsAtPos(head)
  const visible=caret && caret.bottom>=box.top && caret.top<=box.bottom
  const top=editor.lineBlockAtHeight(Math.max(0,box.top-editor.documentTop))
  return {
    anchor:inheritedScroll?.anchor ?? (visible ? head : top.from),
    offset:inheritedScroll?.offset ?? (visible ? Math.max(0,caret.top-box.top) : 0),
    revision:draft?.revision ?? 0,
    editor:editor.state.toJSON(stateFields),
    sourceMode,
    sourceFolds,
    sourceBaseline,
    position:lastPosition,
    focused:true
  }
}
async function switchView(){
  if(!writable||!editor||offline||replayRequest||switching||transferring)return
  if(editor.composing){status('请先完成当前中文输入。');return}
  transferring=true
  setWritable(writable)
  try{
    await flush()
    const claim=await call(floating?'openSide':'openFloat',{key:video.key,state:snapshotEditor()})
    if(!claim)throw Error('窗口未就绪。')
    status('正在切换窗口…')
    setTimeout(()=>{
      if(!transferring)return
      transferring=false
      setWritable(writable)
      status('目标窗口未接过草稿，可以继续编辑。')
    },10000)
  }catch(error){transferring=false;setWritable(writable);report(error)}
}
function report(error){
  if(sharedLibrary && error.code==='library_changed')setWritable(false)
  status(error.message ?? String(error))
}
function context(){
  let position=lastPosition
  if (editor && !sourceMode && position!=null) {
    const doc=editor.state.doc
    const item=bulletFor(doc,doc.lineAt(Math.min(position,doc.length)).number)
    if (item) foldedRanges(editor.state).between(item.to,item.to,(from)=>{
      if (from===item.to) position=null
    })
  }
  return {sourceMode,key:video?.key,revision:draft?.revision ?? 0,position,focused:editor?.hasFocus ?? false,dirty:!!editor && editor.state.doc.toString()!==(draft?.text ?? '- ')}
}
let contextTimer, publishedContext
function publishContext(){
  if(!writable || !video || offline)return
  const next=context()
  const previous=publishedContext
  const transmit=()=>{
    clearTimeout(contextTimer)
    contextTimer=null
    if(!writable || !video || offline)return
    const current=context()
    const old=publishedContext
    if(old && Object.keys(current).every(key=>current[key]===old[key]))return
    publishedContext=current
    void call('context',{context:current}).catch(error=>{
      if(publishedContext===current)publishedContext=null
      report(error)
    })
  }
  // Publish a dirty transition before the external capture path can use
  // a previously clean cursor. Coalesce later cursor movement.
  if(!previous || previous.key!==next.key || previous.sourceMode!==next.sourceMode || previous.dirty!==next.dirty || previous.revision!==next.revision)transmit()
  else if(!contextTimer)contextTimer=setTimeout(transmit,150)
}
function flush(){
  clearTimeout(timer)
  unsavedSince=0
  const activeVideo=video
  const activeEditor=editor
  if (!activeVideo || !activeEditor || !writable || editConflict) return saving
  const version=editVersion
  const value=activeEditor.state.doc.toString()
  saving=saving.catch(()=>{}).then(async()=>{
    if(activeEditor!==editor || value===draft?.text || (!draft && (!value.trim() || value.trim()==='-')))return
    const revision=draft?.revision ?? 0
    const updated={...activeVideo,text:value,revision:revision+1,updated:Date.now()}
    try { await saveDraft(updated,revision) }
    catch(error) { editConflict=true; updateLibraryBar(); report(error); throw error }
    draft=updated
    if(version===editVersion){status('已保存');publishContext()}
  })
  return saving
}

function setOffline(value,reason='waiting',detail){
  connectionReason=value?reason:null
  const messages={
    waiting:'正在重新连接视频…', unavailable:'视频连接已断开',
    access:'请点击浏览器工具栏的 TSNotes Capture 图标，恢复页面访问。',
    mismatch:'当前标签页播放的是另一部视频。',
    permission:'请授权访问此视频网站，或点击目标页工具栏的 TSNotes Capture 图标。',
    replayError:'连接失败，请重试。'
  }
  const connection=element('video-state')
  const label=value?(detail ?? messages[reason]):'已连接对应视频'
  connection.hidden=!video
  connection.title=label
  connection.setAttribute('aria-label',label)
  connection.dataset.state=value?reason:'ready'
  connection.querySelector('use').setAttribute('href',
    !value?'#icon-link':reason==='waiting'?'#icon-clock':'#icon-alert')
  element('connection-message').textContent=value?label:''
  element('authorize-video').hidden=reason!=='permission' || !replayOrigin
  element('retry-video').hidden=reason!=='replayError'
  element('reconnect').hidden=reason!=='unavailable'
  element('follow-video').hidden=reason!=='mismatch'
  element('open-video').hidden=!['unavailable','mismatch','access'].includes(reason)

  offline=value
  updateToolbar()
  element('video-mismatch').hidden=!value
  if(value)publishedContext=null
}

async function cancelReplay(){
  const request=replayRequest
  replayRequest=null
  if(request)await call('cancelReplay',{request,windowId:replayWindow})
}

async function startReplay(ms){
  if(!video || switching || transferring || capturing || editor?.composing)return
  const key=video.key
  replayTime=ms
  replayOrigin=null
  const request=crypto.randomUUID()
  replayRequest=request
  const oldTab=tabId
  try{
    await flush()
    if(replayRequest!==request||video?.key!==key)return
    if(!pinned && ms!=null && offline && connectionReason==='unavailable')await bind()
    if(replayRequest!==request||video?.key!==key)return
    if(!pinned && !offline && ms!=null){
      const observed=navigation
      const result=await retryMissingReceiver(()=>call('seek',{tabId:oldTab,key,ms}),
        ()=>replayRequest===request && video?.key===key && tabId===oldTab && observed===navigation)
      if(replayRequest===request && result.playing===false)status('已定位，请在视频页点击播放。')
      if(replayRequest===request)replayRequest=null
      return
    }
    const {id:windowId}=await chrome.windows.getCurrent()
    if(replayRequest!==request||video?.key!==key)return
    replayWindow=windowId
    pinned=true
    setOffline(true)
    await call('beginReplay',{request,key,ms,windowId})
    if(replayRequest===request){
      readyRequest=request
      await checkReplay()
      scheduleMediaCheck()
    }
  }catch(error){
    if(replayRequest===request){replayRequest=null;if(editConflict)report(error);else setOffline(true,'replayError',error.message)}
  }
}

async function checkReplay(){
  if(!replayRequest||readyRequest!==replayRequest||replaying)return
  const request=replayRequest
  replaying=true
  try{
    const result=await call('checkReplay',{request,windowId:replayWindow})
    if(request!==replayRequest)return
    if(result.state==='waiting'){setOffline(true);return}
    if(result.state==='activate'){
      replayOrigin=result.origin
      setOffline(true,'permission',replayOrigin?undefined:'请点击目标视频页工具栏的 TSNotes Capture 图标，再继续跳转。')
      return
    }
    replayRequest=null
    if(floating && hostTab!==result.tabId){
      handoffTab=result.tabId
      setOffline(true)
      if(writable && !editor.composing){
        transferring=true
        setWritable(writable)
        try{
          await flush()
          await call('stageReplayHandoff',{key:video.key,target:result.tabId,state:snapshotEditor()})
          setTimeout(()=>{
            if(handoffTab!==result.tabId)return
            handoffTab=undefined
            transferring=false
            setWritable(writable)
          },10000)
        }catch(error){
          transferring=false
          setWritable(writable)
          throw error
        }
      }
      status('请在目标视频页打开 TSNotes Capture 侧栏继续编辑。')
      return
    }
    tabId=result.tabId
    setOffline(false)
    if(writable){
      await call('arm',{automatic:true,key:video.key})
      publishContext()
    }
    status(result.playing===false?'已定位，请在视频页点击播放。':'已连接对应视频。')
  }catch(error){
    if(request===replayRequest || !replayRequest){replayRequest=null;setOffline(true,'replayError',error.message)}
  }finally{replaying=false}
}

async function checkPinned(){
  if(pinned && !replayRequest)await bind()
}

async function selectDraft(item,{edit=false}={}){
  if(switching||transferring||capturing||editor?.composing)throw Error('请先完成当前编辑再切换草稿。')
  switching=true
  try{
    navigation++
    await cancelReplay()
    await flush()
    if(editConflict)throw Error('请先处理当前草稿的保存冲突。')
    if(writable&&video?.key&&(!edit || video.key!==item.key)){
      rememberEditor(video.key)
      await call('clearContext')
      await call('releaseDraft',{key:video.key})
      setWritable(false)
    }
    const wasWritable=writable
    const activeTab=edit && tabId==null
      ? (await chrome.tabs.query({active:true,currentWindow:true}))[0]?.id
      : tabId
    const claim=edit ? await call('claimDraft',{key:item.key,tabId:activeTab}) : {writable:false}
    if(claim.writable && tabId==null)tabId=activeTab
    pinned=true
    setWritable(claim.writable)
    if(video?.key!==item.key || (sharedLibrary && !wasWritable) || !edit)await show(item,await getDraft(item.key),undefined,false,claim.state ?? editorSnapshots.get(item.key),!!claim.state)
    setOffline(true,'waiting')
    toggleIndex(false)
    if(edit && !claim.writable)status(claim.busy?'另一浏览器正在编辑共享资料库。':'草稿正在另一窗口编辑')
  }finally{switching=false}
  await checkPinned()
}

class TimestampWidget extends WidgetType {
  constructor(label,ms){super();this.label=label;this.ms=ms}
  eq(other){return this.ms===other.ms&&this.label===other.label}
  toDOM(){
    const button=document.createElement('button')
    button.className='timestamp'
    button.type='button'
    button.textContent=this.label
    button.title='定位并播放'
    button.addEventListener('mousedown',event=>event.preventDefault())
    button.addEventListener('click',()=>{void startReplay(this.ms)})
    return button
  }
}
class ImageWidget extends WidgetType {
  constructor(url,position,missing){super();Object.assign(this,{url,position,missing})}
  eq(other){return this.url===other.url&&this.position===other.position&&this.missing===other.missing}
  toDOM(){
    const image=document.createElement('img')
    if(this.url)image.src=this.url
    image.alt='视频截图'
    image.loading='lazy'
    const button=document.createElement('button')
    button.type='button'
    button.className='capture-image'
    button.setAttribute('aria-label','选择截图')
    if(this.url)button.append(image)
    else{
      button.classList.add('capture-image-placeholder')
      button.textContent=this.missing?'图片暂不可用':'正在加载图片'
    }
    button.addEventListener('click',()=>{
      const figure=figureAt(editor.state.doc,this.position)
      if(!figure)return
      editor.dispatch({selection:{anchor:figure.from,head:figure.to}})
      editor.focus()
    })
    return button
  }
}
class BulletMarker extends WidgetType {
  constructor(at,expandable,closed){super();Object.assign(this,{at,expandable,closed})}
  eq(other){return this.at===other.at && this.expandable===other.expandable && this.closed===other.closed}
  toDOM(view){
    const mark=document.createElement(this.expandable?'button':'span')
    mark.className='bullet-marker'
    if(!this.expandable){
      mark.textContent='•'
      mark.setAttribute('aria-hidden','true')
      return mark
    }
    mark.type='button'
    mark.title=this.closed?'展开子内容':'折叠子内容'
    mark.setAttribute('aria-label',mark.title)
    mark.setAttribute('aria-expanded',String(!this.closed))
    mark.addEventListener('mousedown',event=>event.preventDefault())
    mark.onclick=()=>{
      if(view.composing)return
      toggleFold(this.at)
      view.focus()
    }
    return mark
  }
}
const previews=ViewPlugin.fromClass(class {
  constructor(view){this.rows=outline(view.state.doc);this.decorations=this.render(view)}
  update(update){if(update.docChanged)this.rows=outline(update.state.doc);if(foldedRanges(update.startState)!==foldedRanges(update.state)||update.docChanged||update.viewportChanged||update.selectionSet||update.focusChanged||update.transactions.some(tr=>tr.effects.some(effect=>effect.is(imageRefresh))))this.decorations=this.render(update.view)}
  render(view){
    const ranges=[]
    const wanted=new Set()
    const folded=new Set()
    foldedRanges(view.state).between(0,view.state.doc.length,from=>folded.add(from))
    const cursor=view.state.selection.main.head
    for(const {from,to} of view.visibleRanges){
      for(let position=from;position<=to;){
        const line=view.state.doc.lineAt(position)
        const active=view.hasFocus&&cursor>=line.from&&cursor<=line.to
        const row=this.rows[line.number]
        if(row.bullet){
          const widget=new BulletMarker(line.from,row.children,folded.has(line.to))
          ranges.push(Decoration.replace({widget}).range(line.from,line.from+row.indent+2))
        } else if(row.indent && row.owner){
          ranges.push(Decoration.replace({}).range(line.from,line.from+row.indent))
        }
        const caption=row.kind==='caption'
        const stamp=caption && line.number===row.figure.picture.number+2 && line.text.trimStart().match(/^\[([\d:]+)\]\(#capture-t=\d+\)/)
        const hint=stamp && line.text.trim()===stamp[0] && !active
        const blank=!line.text.trim()
        const emptyCaption=caption && blank && (line.number===row.figure.picture.number+1 || line.number===row.figure.end-1)
        const hidden=row.kind==='marker'||(emptyCaption&&!active)
        const captionEnd=caption && (line.number===row.figure.end-1 || (!view.state.doc.line(row.figure.end-1).text.trim() && line.number===row.figure.end-2 && !(view.hasFocus && view.state.doc.lineAt(cursor).number===row.figure.end-1)))
        const activeOwner=this.rows[view.state.doc.lineAt(cursor).number].owner
        const lineClass=[row.bullet?'bullet-row':row.owner?'continuation':'',row.kind==='picture'?'figure-row':'',caption?'caption-row':'',captionEnd?'caption-end':'',hint?'caption-hint':'',stamp?'caption-stamp':'',caption && (line.number===row.figure.picture.number+2 || (active && line.number===row.figure.picture.number+1))?'caption-start':'',hidden?'figure-space':'',view.hasFocus&&row.owner&&row.owner===activeOwner?'active-guide':''].filter(Boolean).join(' ')
        ranges.push(Decoration.line({class:lineClass,attributes:{style:`--depth:${row.depth};--guides:${row.guides}`}}).range(line.from))
        for(const match of line.text.matchAll(/\[([\d:]+)\]\(#capture-t=(\d+)\)|!\[\[([^\]]+)\]\]/g)){
          if(caption && match[3])continue
          if(match[3] && !/^[a-f\d-]+\.webp$/i.test(match[3]))continue
          if(match[3])wanted.add(match[3])
          const url=assetUrls.get(match[3])?.url
          const widget=match[3]?new ImageWidget(url,line.from+match.index,unavailableImages.has(match[3])):new TimestampWidget(match[1],Number(match[2]))
          ranges.push(Decoration.replace({widget}).range(line.from+match.index,line.from+match.index+match[0].length))
        }
        if(row.kind==='marker' && line.from+row.indent<line.to) ranges.push(Decoration.replace({}).range(line.from+row.indent,line.to))
        position=line.to+1
      }
    }
    requestVisibleImages(wanted)
    trimImages()
    return Decoration.set(ranges,true)
  }
},{decorations:instance=>instance.decorations,provide:plugin=>EditorView.atomicRanges.of(view=>view.plugin(plugin)?.decorations ?? Decoration.none)})

function hasChildren(doc,bullet){
  for(let i=bullet.number+1;i<=doc.lines;i++){
    const next=doc.line(i)
    if(next.text.trim())return indentation(next)>indentation(bullet)
  }
  return false
}
function newLine(view,soft=false){
  if(view.composing)return false
  const {doc,selection}=view.state
  const cursor=selection.main.head
  const line=doc.lineAt(cursor)
  const figure=figureAt(doc,cursor)
  const bullet=bulletFor(doc,figure ? figure.start-1 : line.number)
  if(!bullet)return false
  const indent=indentation(bullet)
  if(soft){
    if(figure && !captionAt(doc,cursor))return true
    if(figure){
      const caption=captionAt(doc,cursor)
      const start=line.from+indentation(line)
      const stamp=line.number===caption.first && line.text.trimStart().match(/^\[[\d:]+\]\(#capture-t=\d+\) ?/)
      if(selection.main.from<start+(stamp?.[0]?.length ?? 0))return true
      if(selection.main.to>doc.line(figure.end-1).to)return true
    }
    const prefix=' '.repeat(indent+4)
    view.dispatch(view.state.replaceSelection('\n'+prefix))
    return true
  }
  const end=subtreeEnd(doc,bullet,figure)
  if(bullet.number===line.number && !line.text.slice(indent+2).trim() && end.number===line.number){
    const replacement=indent>0 ? ' '.repeat(Math.max(0,indent-4))+'- ' : ''
    view.dispatch({changes:{from:line.from,to:line.to,insert:replacement},selection:{anchor:line.from+replacement.length}})
    return true
  }
  if(line.number===bullet.number && cursor<line.to && end.number===line.number){
    view.dispatch(view.state.replaceSelection('\n'+' '.repeat(indent)+'- '))
    return true
  }
  const insert='\n'+' '.repeat(indent)+'- '
  view.dispatch({changes:{from:end.to,insert},selection:{anchor:end.to+insert.length},scrollIntoView:true})
  return true
}
function deleteSelectedFigure(view){
  if(view.composing)return false
  const {doc,selection}=view.state
  const range=selection.main
  const figure=figureAt(doc,range.head)
  if(!figure || range.from!==figure.from || range.to!==figure.to)return false
  view.dispatch({changes:{from:figure.from,to:figure.after},selection:{anchor:figure.from},userEvent:'delete.figure'})
  return true
}
function backspace(view){
  if(view.composing)return false
  if(deleteSelectedFigure(view))return true
  const {doc,selection}=view.state
  const range=selection.main
  const figure=figureAt(doc,range.head)
  if(!range.empty)return false
  const line=doc.lineAt(range.head)
  const blank=blankAfterFigure(doc,range.head)
  if(blank){
    view.dispatch({changes:blank,selection:{anchor:blank.from},userEvent:'delete.backward'})
    return true
  }
  if(line.number>1 && range.head===line.from){
    const previous=doc.line(line.number-1)
    const preceding=figureAt(doc,previous.to)
    if(preceding?.end===previous.number)return true
  }
  if(figure && (line.number===figure.picture.number || line.number===figure.end)){
    view.dispatch({selection:{anchor:figure.from,head:figure.to}})
    return true
  }
  if(figure && line.number>figure.picture.number && line.number<figure.end){
    const start=line.from+indentation(line)
    const first=figure.picture.number+2
    const stamp=line.number===first && line.text.trimStart().match(/^\[[\d:]+\]\(#capture-t=\d+\) ?/)
    if(range.head<=start+(stamp ? stamp[0].length : 0)){
      if(line.number>first){
        const previous=doc.line(line.number-1)
        view.dispatch({changes:{from:previous.to,to:start},selection:{anchor:previous.to},userEvent:'delete.backward'})
      }
      return true
    }
  }
  if(/^\s*- $/.test(line.text) && range.head===line.to && subtreeEnd(doc,line).number===line.number){
    const depth=indentation(line)
    const replacement=depth>0 ? ' '.repeat(Math.max(0,depth-4))+'- ' : ''
    view.dispatch({changes:{from:line.from,to:line.to,insert:replacement},selection:{anchor:line.from+replacement.length}})
    return true
  }
  return false
}
function indentItem(view,delta){
  if(view.composing)return false
  const doc=view.state.doc
  const bullet=bulletFor(doc,doc.lineAt(view.state.selection.main.head).number)
  if(!bullet || (delta<0 && indentation(bullet)<4))return false
  if(delta>0){
    let previous=bullet.number-1
    while(previous>0 && (!doc.line(previous).text.trim()||indentation(doc.line(previous))>indentation(bullet)))previous--
    if(!previous||!/^\s*- /.test(doc.line(previous).text)||indentation(doc.line(previous))!==indentation(bullet))return false
  }
  const end=subtreeEnd(doc,bullet)
  const changes=[]
  for(let number=bullet.number;number<=end.number;number++){
    const line=doc.line(number)
    if(!line.text.trim())continue
    changes.push(delta>0?{from:line.from,insert:'    '}:{from:line.from,to:line.from+4})
  }
  view.dispatch({changes})
  return true
}
function toggleFold(position){
  if (!editor) return
  const line=editor.state.doc.lineAt(position ?? editor.state.selection.main.head)
  const bullet=bulletFor(editor.state.doc,line.number)
  if(!bullet)return
  editor.dispatch({selection:{anchor:bullet.to}})
  if(!unfoldCode(editor)){
    foldCode(editor)
    lastPosition=null
    publishContext()
  }
}

async function show(identity,stored,cursor,focus=false,restored,restorePosition=true){
  binding++
  unmountNoteNavigation?.()
  unmountNoteNavigation=undefined
  editor?.destroy()
  resetImages()
  editor=null
  video=identity
  draft=stored
  editConflict=false
  lastPosition=restored?.position ?? cursor ?? null
  if(floating){
    const filename=identity?.url && new URL(identity.url).searchParams.get('path')?.split('/').pop()
    const title=filename || identity?.title || '等待视频'
    void call('floatTitle',{title}).catch(()=>{})
  }
  if(!identity){sourceMode=false;updateToolbar();return}
  const doc=stored?.text ?? '- '
  sourceMode=restored?.sourceMode===true && restored.revision===(stored?.revision ?? 0) && restored.editor?.doc===doc
  sourceFolds=sourceMode ? restored.sourceFolds ?? [] : []
  sourceBaseline=sourceMode ? restored.sourceBaseline ?? [] : []
  noteExtensions=[markdown(),typedTimestamps(()=>video,()=>editor && canConvert(editor)),previews,codeFolding(),
    EditorView.domEventHandlers({mousedown(event,view){
      const row=event.target.closest?.('.caption-row')
      if(!row||event.button!==0||event.shiftKey||event.target.closest('button'))return false
      const line=view.state.doc.lineAt(view.posAtDOM(row))
      const figure=figureAt(view.state.doc,line.from)
      if(!figure)return false
      const position=view.posAtCoords({x:event.clientX,y:event.clientY},false)
      if(line.number>=figure.picture.number+2 && position!=null && position>=line.from && position<=line.to)return false
      const caption=view.state.doc.line(Math.max(line.number,figure.picture.number+2))
      view.dispatch({selection:{anchor:caption.to},userEvent:'select.pointer'})
      view.focus()
      return true
    },keydown(event,view){
      if(event.key==='Backspace'&&event.repeat){
        const {doc,selection}=view.state
        const range=selection.main
        const figure=figureAt(doc,range.head)
        if(figure && range.from===figure.from && range.to===figure.to)return true
      }
      if(event.key!=='Enter'||event.altKey===event.ctrlKey||event.metaKey||event.shiftKey)return false
      if(event.isComposing||view.composing||event.keyCode===229)return false
      if(!event.repeat)void command(event.altKey?'captureScreenshot':'newBulletWithScreenshot')
      return true
    },paste(event,view){
      const file=[...event.clipboardData?.files ?? []].find(item=>/^image\/(png|jpeg|webp|gif)$/i.test(item.type))
      if(!canConvert(view))return false
      if(!file)return pasteTimestampText(event,view,video)
      event.preventDefault()
      void pasteImage(file,view).catch(report)
      return true
    }}),
    EditorState.transactionFilter.of(tr=>{
      if (internal || !tr.docChanged || !writable || transferring ||
        !(tr.isUserEvent('delete') || tr.isUserEvent('input') || tr.isUserEvent('move'))) return tr
      const selection=tr.startState.selection.main
      if(tr.isUserEvent('input')&&selection.empty){
        const doc=tr.startState.doc
        const figure=figureAt(doc,selection.head)
        const line=doc.lineAt(selection.head)
        if(figure && !captionAt(doc,selection.head)){
          let inserted=''
          let count=0
          tr.changes.iterChanges((from,to,_a,_b,text)=>{
            count++
            if(from===to)inserted=text.toString()
          })
          if(count===1&&inserted&&!inserted.includes('\n')){
            const caption=doc.line(line.number<=figure.picture.number+1?figure.picture.number+2:figure.end-1)
            return {changes:{from:caption.to,insert:inserted},selection:{anchor:caption.to+inserted.length},userEvent:'input.type'}
          }
        }
      }
      const changes=remainingFigureParts(tr.startState.doc,tr.changes)
      return changes.length ? [tr,{changes,sequential:true}] : tr
    }),
    foldService.of((state,from)=>{
      const line=state.doc.lineAt(from)
      if(!/^\s*- /.test(line.text))return null
      const end=subtreeEnd(state.doc,line)
      return end.to>line.to ? {from:line.to,to:end.to} : null
    }),Prec.highest(keymap.of([
      {key:'Mod-Alt-l',run:view=>{if(view.composing)return false;toggleFold();return true}},
      {key:'Enter',run:view=>newLine(view)},
      {key:'Shift-Enter',run:view=>newLine(view,true)},
      {key:'Backspace',run:backspace},
      {key:'Delete',run:view=>{
        if(view.composing)return false
        if(deleteSelectedFigure(view))return true
        const {doc,selection}=view.state
        const line=doc.lineAt(selection.main.head)
        return selection.main.empty && selection.main.head===line.to && figureAt(doc,line.to)?.end===line.number
      }},
      {key:'Tab',run:view=>indentItem(view,1),shift:view=>indentItem(view,-1)},
      {key:'Mod-Enter',run:view=>{if(view.composing)return false;void command('newBulletWithTimestamp');return true}},
      {key:'Mod-b',run:view=>{if(view.composing)return false;view.dispatch(view.state.replaceSelection('**'+view.state.sliceDoc(view.state.selection.main.from,view.state.selection.main.to)+'**'));return true}}
    ]))]
  const extensions=[history(),EditorView.lineWrapping,
    noteMode.of(sourceMode ? sourceExtensions : noteExtensions),
    EditorState.changeFilter.of(transaction=>!transaction.docChanged || internal || (writable && !transferring && !committingCapture)),
    keymap.of([...historyKeymap,...defaultKeymap]),
    EditorView.updateListener.of(update=>{
      if(internal)return
      if(update.selectionSet||update.docChanged){
        inheritedScroll=undefined
        lastPosition=update.state.selection.main.head
        updateConversionLabel()
      }
      if(update.docChanged){
        if(sourceMode){
          sourceFolds=sourceFolds.map(({from,to})=>({
            from:update.changes.mapPos(from,-1),to:update.changes.mapPos(to,1)
          })).filter(({from,to})=>from<to)
        }
        editVersion++
        status('保存中')
        publishContext()
        const now=performance.now()
        unsavedSince ||= now
        clearTimeout(timer)
        timer=setTimeout(()=>void flush().catch(report),Math.max(0,Math.min(200,1000-(now-unsavedSince))))
      } else if(update.selectionSet||update.focusChanged) publishContext()
    })]
  let state
  if(restored?.revision===(stored?.revision ?? 0) && restored.editor?.doc===doc){
    try{state=EditorState.fromJSON(restored.editor,{extensions},stateFields)}catch{}
  }
  const keepPosition=!!state && restorePosition
  const initialPosition=Math.min(cursor ?? doc.length,doc.length)
  state ??= EditorState.create({doc,selection:{anchor:initialPosition},extensions})
  if(!keepPosition && (state.selection.main.head!==initialPosition || !state.selection.main.empty)){
    state=state.update({selection:{anchor:initialPosition}}).state
  }
  const anchor=keepPosition && Number.isInteger(restored.anchor)
    ? {anchor:restored.anchor,offset:restored.offset}
    : undefined
  const scrollTo=anchor
    ? EditorView.scrollIntoView(anchor.anchor,{y:'start',yMargin:Math.min(anchor.offset,Math.max(0,element('editor').clientHeight-32))})
    : EditorView.scrollIntoView(state.selection.main.head,{y:'end'})
  editor=new EditorView({parent:element('editor'),state,scrollTo})
  lastPosition=state.selection.main.head
  updateToolbar()
  inheritedScroll=anchor
  unmountNoteNavigation=mountNoteNavigation(editor,element('note-jump'),!keepPosition && cursor==null)
  // A second handoff can happen before the first layout has measured every line.
  const clearScrollAnchor=()=>{inheritedScroll=undefined}
  for(const type of ['wheel','touchmove','pointerdown']){
    editor.scrollDOM.addEventListener(type,clearScrollAnchor,{passive:true})
  }
  if(focus || (keepPosition && restored.focused) || (!keepPosition && writable && element('library').hidden))editor.focus()
}

let switching=false, pendingBind=false
let reconnectAttempt=0
let loadingVideo=false

const reconnectDelays=[500,1000,2000,4000]
function showProbeFailure(error){
  if(!editor)return status(error.message)
  if(error.code==='access_required'){
    reconnectAttempt=reconnectDelays.length
    setOffline(true,'access')
  }else if(['receiver_missing','video_not_ready','target_changed'].includes(error.code) &&
      reconnectAttempt<reconnectDelays.length){
    setOffline(true)
  }else setOffline(true,'unavailable')
}
async function bind(force=false, duringCapture=false){
  if(sharedLibrary && !libraryConfig)return
  if(force && switching){pendingBind=true;return}
  if(!authorized || switching || transferring || (capturing && !duringCapture) || editConflict || (loadingVideo && !force))return
  switching=true
  const observed=navigation
  try{
    const active=floating ? {id:hostTab} : (await chrome.tabs.query({active:true,currentWindow:true}))[0]
    if(active?.id==null || observed!==navigation)return
    const oldId=tabId
    let identity
    try {
      const result=await call('probe',{tabId:active.id,recover:oldId===active.id && !!video})
      identity=result?.identity
    } catch(error){
      if(observed===navigation){
        if(editor && active.id!==oldId)setOffline(true,'unavailable')
        else showProbeFailure(error)
      }
      return
    }
    if(observed!==navigation || !identity)return
    if(pinned && video?.legacyVideoKey===identity.key){
      identity={...identity,key:video.key,legacyVideoKey:identity.key}
    }
    if(video && video.key!==identity.key && !force){
      setOffline(true,'mismatch')
      return
    }
    if(!force && video?.key===identity.key){
      const recovering=offline || oldId!==active.id
      if(recovering && writable){
        const key=video.key
        try {
          if(!await call('renewDraft',{tabId:active.id,key,dirty:context().dirty}))setWritable(false)
          if(observed!==navigation)return
          if(writable){
            await call('arm',{tabId:active.id,automatic:true,key})
            if(observed!==navigation)return
            await call('context',{tabId:active.id,context:context()})
          }
        }catch(error){
          if(observed===navigation)showProbeFailure(error)
          return
        }
      }
      if(observed!==navigation)return
      tabId=active.id
      video.duration=identity.duration
      reconnectAttempt=0
      setOffline(false)
      return
    }
    await flush()
    if(editConflict || observed!==navigation||pinned)return
    if(writable&&video?.key&&video.key!==identity.key){
      rememberEditor(video.key)
      await call('clearContext')
      await call('releaseDraft',{key:video.key})
    }
    const currentPosition=editor && video?.key===identity.key && (!sharedLibrary || writable) ? snapshotEditor() : undefined
    tabId=active.id
    const claim=await call('claimDraft',{key:identity.key})
    setOffline(false)
    setWritable(claim.writable)
    await show(identity,await getDraft(identity.key),undefined,false,claim.state ?? currentPosition ?? editorSnapshots.get(identity.key),!!(claim.state ?? currentPosition))
    if(writable){
      await call('arm',{automatic:true,key:identity.key})
      publishContext()
    }
    status(writable ? (draft?'已恢复草稿':'可开始记录') : claim.busy ? '另一浏览器正在编辑共享资料库。' : '草稿正在另一窗口编辑')
    scheduleMediaCheck()
    if(!floating && claim.state)await call('closeFloat')
  } finally {
    switching=false
    if(pendingBind){pendingBind=false;void bind(true).catch(report)}
    else if(mediaTimer==null)scheduleMediaCheck()
  }
}
let capturing=false, committingCapture=false
async function retryMissingReceiver(operation, stillCurrent){
  try{return await operation()}
  catch(error){
    // A missing receiver guarantees the command never reached the page.
    if(error.code!=='receiver_missing' || !stillCurrent())throw error
    reconnectAttempt=0
    setOffline(true)
    await bind(false,true)
    if(offline || !stillCurrent())throw error
    return operation()
  }
}
async function command(action,kmTarget){
  if(capturing || sourceMode){
    if(kmTarget)throw Error('请先完成当前采集或退出源码模式。')
    return
  }
  capturing=true
  try{
    if(!writable||transferring||!video||replayRequest||switching||editConflict||editor?.composing)throw Error('请先绑定当前视频。')
    if(kmTarget && (kmTarget.id!==tabId || kmTarget.key!==video.key || !element('library').hidden || offline)){
      throw Error('当前编辑窗口与前台视频不一致。请先保存并释放编辑权。')
    }
    const previous=editor
    const key=video.key
    const sourceTab=tabId
    const focused=enteringPosition?.focused ?? previous.hasFocus
    const position=enteringPosition ? enteringPosition.position : context().position
    const initialDoc=previous.state.doc
    const initialSelection=previous.state.selection
    const observed=navigation
    const stillCurrent=()=>previous===editor && initialDoc===previous.state.doc &&
      initialSelection.eq(previous.state.selection) && video?.key===key && tabId===sourceTab && writable && observed===navigation
    enteringPosition=null
    if(offline && (connectionReason==='waiting' || connectionReason==='unavailable'))await bind(false,true)
    if(offline || !stillCurrent())throw Error('请先绑定当前视频。')
    await flush()
    const caption=action==='insertTimestamp' && position!=null && captionAt(initialDoc,position)
    const unchanged=()=>stillCurrent() && !offline
    if(!unchanged())throw Error('编辑位置已变化，请重试。')
    if(caption){
      const {ms}=await retryMissingReceiver(()=>call('sampleTime',{key,kmTarget}),stillCurrent)
      if(!unchanged()||previous.composing||previous.state.selection.main.head!==position)throw Error('图注已变化，请重新插入时间戳。')
      const changes=captionTimestampChange(initialDoc,caption,timestamp(ms))
      previous.dispatch({changes,userEvent:'input.capture'})
      if(focused)previous.focus()
      await flush()
    }else{
      // Keep the saved editor revision stable while the worker commits the attachment.
      committingCapture=true
      const result=await retryMissingReceiver(
        ()=>call('command',{action,key,kmTarget,pause:element('pause').value,context:{...context(),position,focused}}),stillCurrent)
      if(previous===editor && result?.revision)await applyCapture(result).catch(report)
    }
  }catch(error){report(error);if(kmTarget)throw error}
  finally{enteringPosition=null;capturing=false;committingCapture=false}
}
chrome.runtime.onMessage.addListener(message=>{
  if(message?.type==='captureMediaChanged'){
    if(authorized && Number.isInteger(message.tabId) && (floating ? message.tabId===hostTab : tabId==null || message.tabId===tabId)){
      if(!loadingVideo && !(offline && connectionReason==='waiting' && mediaTimer!=null))scheduleMediaCheck(100)
    }
    return
  }
  if(message?.type==='viewRequested'&&!floating&&authorized){
    transferring=false
    pinned=false
    void cancelReplay().then(()=>bind(true)).catch(report)
    return
  }
  if(message?.type==='viewTransferred' && (message.tabId===tabId || (floating && message.tabId===handoffTab)) && message.key===video?.key &&
      ((floating && message.target==='sidebar') || (!floating && message.target==='float'))){
    transferring=false
    setWritable(false)
    scheduleMediaCheck()
    if(floating && handoffTab===message.tabId){
      handoffTab=undefined
      void call('closeFloat').catch(report)
    }
    status('已切换编辑窗口')
    return
  }
  if(message?.type==='draftChanged')void applyCapture(message).catch(report)
})
let applying=Promise.resolve()
function applyCapture(message){
  const next=applying.catch(()=>{}).then(async()=>{
    if(!authorized||!editor||message.tabId!==tabId||message.key!==video?.key||
      (message.revision!=null&&message.revision<=(draft?.revision ?? 0)))return

    if(editor.state.doc.toString()!==(draft?.text ?? '- ')){
      editConflict=true
      status('新截图与未保存编辑冲突。请复制本地文字后重新打开侧栏。')
      return
    }
    const previous=editor
    const oldSelection=previous.state.selection
    const revision=await getDraft(message.key)
    if(!revision||revision.revision<= (draft?.revision ?? 0)||editor!==previous)return
    if(previous.state.doc.toString()!==(draft?.text ?? '- ')){
      editConflict=true
      status('新截图与未保存编辑冲突。请复制本地文字后重新打开侧栏。')
      return
    }
    if(message.imageId)unavailableImages.delete(message.imageId)
    draft=revision
    lastPosition=message.cursor
    internal=true
    const old=previous.state.doc.toString()
    let from=0
    while(from<old.length&&from<revision.text.length&&old[from]===revision.text[from])from++
    let tail=0
    while(tail<old.length-from&&tail<revision.text.length-from&&old[old.length-1-tail]===revision.text[revision.text.length-1-tail])tail++
    previous.dispatch({changes:{from,to:old.length-tail,insert:revision.text.slice(from,revision.text.length-tail)},selection:previous.hasFocus && previous.state.selection.eq(oldSelection) ? {anchor:Math.min(message.cursor,revision.text.length)} : undefined,scrollIntoView:previous.hasFocus,annotations:Transaction.userEvent.of('input.capture')})
    internal=false
    publishContext()
    status('已保存')
  })
  applying=next
  return next
}

async function pasteImage(file,view) {
  const key=video.key
  const position=view.state.selection.main.head
  const initialDoc=view.state.doc
  const bitmap=await createImageBitmap(file)
  const canvas=document.createElement('canvas')
  try{
    const scale=Math.min(1,1600/Math.max(bitmap.width,bitmap.height))
    canvas.width=Math.max(1,Math.round(bitmap.width*scale))
    canvas.height=Math.max(1,Math.round(bitmap.height*scale))
    canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height)
  }finally{bitmap.close()}
  if(!canConvert(view)||video?.key!==key||view.state.doc!==initialDoc)throw Error('插入位置已变化，请重新粘贴。')
  await flush()
  if(!canConvert(view)||view.state.doc!==initialDoc)throw Error('插入位置已变化，请重新粘贴。')
  await call('pasteImage',{key,position,image:canvas.toDataURL('image/webp',0.92),revision:draft?.revision ?? 0})
}

async function exportDraft(key,formal=false){
  const stored=await getDraft(key)
  if(!stored)throw Error('还没有可导出的草稿。')
  const images=await imagesFor(key)
  if(!await confirmSourceIssues(sourceIssues(stored.text,new Set(images.map(image=>image.id)))))return
  const contents=await makeExport(stored,images,formal)
  const url=URL.createObjectURL(new Blob([contents],{type:'application/zip'}))
  const link=document.createElement('a')
  link.href=url
  link.download='tsnotes-capture.zip'
  link.click()
  setTimeout(()=>URL.revokeObjectURL(url),10000)
}
let indexRefresh=0, searchTimer
let indexScroll=0
async function refreshIndex(){
  const request=++indexRefresh
  const filter=element('search').value.toLowerCase()
  const drafts=(await listDrafts())
    .map(item=>({item,title:draftTitle(item)+(item.legacyVideoKey ? ' · '+item.migrationSources.join('、')+' 保留版本' : '')}))
    .filter(({item,title})=>(title+'\n'+item.text).toLowerCase().includes(filter))
    .sort((a,b)=>b.item.updated-a.item.updated)
  if(request!==indexRefresh)return
  const rows=document.createDocumentFragment()
  const counts=await Promise.all(drafts.map(async ({item})=>{
    if(Number.isSafeInteger(item.imageCount) && item.imageCount>=0)return item.imageCount
    const references=new Set([...item.text.matchAll(/!\[\[([a-f\d-]+\.webp)\]\]/gi)].map(match=>match[1]))
    if(!references.size)return 0
    return (await call('imageKeysFor',{key:item.key})).filter(id=>references.has(id)).length
  }))
  if(request!==indexRefresh)return
  for(const [index,{item,title}] of drafts.entries()){
    const row=document.createElement('li')
    const count=counts[index]
    const heading=document.createElement('button')
    heading.className='draft-title'
    heading.textContent=title
    heading.onclick=()=>void selectDraft(item).catch(report)
    const meta=document.createElement('div')
    meta.className='draft-meta'
    meta.textContent=new URL(item.url).hostname+' · '+count+' 张图 · '+new Date(item.updated).toLocaleDateString()
    const actions=document.createElement('div')
    actions.className='draft-actions'
    row.append(heading,meta,actions)
    const itemButton=(title,action,parent=actions)=>{
      const button=document.createElement('button')
      button.textContent=title
      button.onclick=()=>void action().catch(report)
      parent.append(button)
    }
    itemButton('编辑',()=>selectDraft(item,{edit:true}))
    itemButton('打开视频',async()=>{await selectDraft(item);await startReplay()})
    const more=document.createElement('details')
    more.className='menu draft-more'
    const summary=document.createElement('summary')
    summary.textContent='更多'
    summary.setAttribute('aria-label','笔记的更多操作')
    const options=document.createElement('div')
    options.className='draft-options'
    more.append(summary,options)
    actions.append(more)
    itemButton('导出',()=>exportDraft(item.key),options)
    itemButton('删除',async()=>{
      if(sharedLibrary && !writable)throw Error('请先取得编辑权再删除笔记。')
      if(!confirm('删除该草稿及其截图？'))return
      await flush()
      if(editConflict)throw Error('请先处理未保存的修改。')
      const previouslyWritable=video?.key===item.key && writable
      const claim=await call('claimDraft',{key:item.key})
      if(!claim.writable)throw Error(claim.busy?'另一浏览器正在编辑共享资料库。':'草稿正在另一窗口编辑。')
      try{
        await removeDraft(item.key,item.revision)
        if(video?.key===item.key)await show(video,undefined)
      }finally{
        if(!previouslyWritable)await call('releaseDraft',{key:item.key})
      }
      await refreshIndex()
    },options)
    rows.append(row)
  }
  element('drafts').replaceChildren(rows)
  element('library').scrollTop=indexScroll
}
function toggleIndex(visible){
  const scroll=element('library').scrollTop
  if(!visible)indexScroll=scroll
  element('library').hidden=!visible
  element('search').hidden=!visible
  element('library-menu').open=false
  element('capture').hidden=visible
  updateImageVisibility()
  const index=element('index')
  index.title=visible?'返回笔记':'草稿索引'
  index.setAttribute('aria-label',index.title)
  index.setAttribute('aria-expanded',String(visible))
  index.querySelector('use').setAttribute('href',visible?'#icon-back':'#icon-drafts')
  element('more').open=false
  enteringPosition=null
  updateToolbar()
  if(visible){
    void cancelReplay().catch(report)
    scheduleMediaCheck(null)
    element('search').focus()
    void refreshIndex().catch(report)
  }else{
    indexRefresh++
    requestVisibleImages(visibleImages)
    scheduleMediaCheck(0)
    if(editor)editor.focus()
    else index.focus()
  }
}
let togglingIndex=false
element('index').onclick=()=>void (async()=>{
  if(togglingIndex)return
  if(editor?.composing){status('请先完成当前中文输入。');return}
  togglingIndex=true
  try{
    await flush()
    toggleIndex(element('library').hidden)
  }finally{togglingIndex=false}
})().catch(report)
function imageCleanupSize(bytes){
  if(bytes<1024)return bytes+' B'
  const megabytes=bytes>=1024*1024
  return (bytes/(megabytes ? 1024*1024 : 1024)).toFixed(1)+(megabytes ? ' MB' : ' KB')
}

element('clean-images').onclick=()=>void (async()=>{
  const button=element('clean-images')
  if(sharedLibrary && !writable)return
  if(button.disabled || element('library').hidden)return
  button.disabled=true
  try{
    status('正在检查未引用图片…')
    const preview=await call('previewImageCleanup')
    if(element('library').hidden){status('');return}
    const dialog=element('image-cleanup')
    element('image-cleanup-summary').textContent=preview.count
      ? '可清理 '+preview.count+' 张图片，共 '+imageCleanupSize(preview.bytes)+'。'
      : '可清理 0 张图片，共 0 B。'
    element('confirm-image-cleanup').hidden=!preview.token
    dialog.returnValue=''
    status('')
    dialog.showModal()
    await new Promise(resolve=>dialog.addEventListener('close',resolve,{once:true}))
    if(dialog.returnValue!=='clean' || !preview.token)return
    const result=await call('cleanUnusedImages',{token:preview.token})
    status('已清理 '+result.count+' 张图片，共 '+imageCleanupSize(result.bytes)+'。')
  }finally{
    button.disabled=false
    if(!button.hidden)button.focus()
  }
})().catch(report)
element('open-video').onclick=()=>void startReplay()
element('retry-video').onclick=()=>void startReplay(replayTime)
element('authorize-video').onclick=()=>{
  if(!replayOrigin)return
  const request=replayRequest
  void chrome.permissions.request({origins:[replayOrigin]}).then(granted=>{
    if(request!==replayRequest)return
    if(granted)scheduleMediaCheck(0)
    else setOffline(true,'permission','仍可点击目标视频页工具栏的 TSNotes Capture 图标。')
  }).catch(report)
}
element('video-state').onclick=()=>{
  if(!offline)return
  const action=[...element('video-mismatch').querySelectorAll('button')].find(button=>!button.hidden)
  if(action)action.focus()
}
element('reconnect').onclick=()=>{
  reconnectAttempt=0
  setOffline(true)
  scheduleMediaCheck(0)
}
element('follow-video').onclick=()=>void (async()=>{
  if(switching||transferring||capturing||editor?.composing)return
  await flush()
  if(editConflict)throw Error('请先处理未保存的修改。')
  await cancelReplay()
  pinned=false
  await bind(true)
})().catch(report)
function scheduleSearch(){
  indexScroll=0
  clearTimeout(searchTimer)
  indexRefresh++
  searchTimer=setTimeout(()=>{if(!element('library').hidden)void refreshIndex().catch(report)},120)
}
element('search').oninput=event=>{if(!event.isComposing)scheduleSearch()}
element('search').addEventListener('compositionend',scheduleSearch)
for(const [id,action] of [['timestamp','insertTimestamp'],['shot','captureScreenshot'],['new-shot','newBulletWithScreenshot'],['new-shot-menu','newBulletWithScreenshot']]){
  element(id).onpointerdown=()=>{enteringPosition=context()}
  element(id).onmousedown=event=>{if(editor?.hasFocus)event.preventDefault()}
  element(id).onclick=()=>{if(!enteringPosition)enteringPosition=context();void command(action)}
}
async function confirmSourceIssues(issues){
  if(!issues.length)return true
  const dialog=element('source-warning')
  if(dialog.open)return false
  const lines=issues.slice(0,5).map(issue=>'第 '+issue.line+' 行 '+issue.label)
  if(issues.length>5)lines.push('另有 '+(issues.length-5)+' 处')
  element('source-warning-lines').replaceChildren(...lines.map(line=>{
    const item=document.createElement('li')
    item.textContent=line
    return item
  }))
  dialog.returnValue=''
  dialog.showModal()
  await new Promise(resolve=>dialog.addEventListener('close',resolve,{once:true}))
  return dialog.returnValue==='continue'
}

async function toggleSourceMode(){
  const view=editor
  if(!view || sourceTogglePending || capturing || transferring || !element('library').hidden)return
  if(view.composing){status('请先完成当前中文输入。');return}
  const doc=view.state.doc
  const key=video.key
  const entering=!sourceMode
  sourceTogglePending=true
  try{
    const ids=await call('imageKeysFor',{key})
    const stillCurrent=()=>view===editor && view.state.doc===doc && !transferring &&
      !capturing && !view.composing && element('library').hidden
    if(!stillCurrent())return
    const issues=sourceIssues(doc.toString(),new Set(ids))
    if(!entering){
      const previous=[...sourceBaseline]
      const added=issues.filter(issue=>{
        const index=previous.indexOf(issue.signature)
        if(index<0)return true
        previous.splice(index,1)
        return false
      })
      if(!await confirmSourceIssues(added)){if(view===editor)view.focus();return}
      if(!stillCurrent())return
    }
    const scroll=view.scrollSnapshot()
    if(entering){
      sourceFolds=[]
      foldedRanges(view.state).between(0,doc.length,(from,to)=>sourceFolds.push({from,to}))
      sourceBaseline=issues.map(issue=>issue.signature)
      visibleImages=new Set()
    }
    sourceMode=entering
    view.dispatch({effects:[noteMode.reconfigure(entering ? sourceExtensions : noteExtensions),scroll]})
    if(!entering){
      const effects=[]
      for(const {from} of sourceFolds){
        const row=doc.lineAt(from)
        if(row.to!==from || !/^\s*- /.test(row.text))continue
        const end=subtreeEnd(doc,row)
        if(end.to>from && !(view.state.selection.main.head>from && view.state.selection.main.head<=end.to)){
          effects.push(foldCode.of({from,to:end.to}))
        }
      }
      if(effects.length)view.dispatch({effects})
      sourceFolds=[]
      sourceBaseline=[]
    }
    updateToolbar()
    if(writable && tabId!=null){
      const current=context()
      publishedContext=current
      void call('context',{context:current}).catch(error=>{
        publishedContext=null
        report(error)
      })
    }
    view.focus()
  }finally{sourceTogglePending=false}
}

element('source-mode').onmousedown=event=>{if(editor?.hasFocus)event.preventDefault()}
element('source-mode').onclick=()=>void toggleSourceMode().catch(report)
element('fold').onclick=()=>toggleFold()
element('fold-all').onclick=()=>{if(editor)foldAll(editor)}
element('convert-time').onmousedown=event=>event.preventDefault()
element('convert-time').onclick=()=>void (async()=>{
  const view=editor
  if(!view || !canConvert(view))return
  const message=await convertSelection(view,video,()=>canConvert(view))
  if(view!==editor)return
  if(message)status(message)
  view.focus()
})().catch(report)
element('unfold').onclick=()=>{if(editor)unfoldAll(editor)}
element('export').onclick=()=>void flush().then(()=>exportDraft(video?.key)).catch(report)
element('export-tsnotes').onclick=()=>void flush().then(()=>exportDraft(video?.key,true)).catch(report)
element('switch-view').title=floating?'切回侧栏':'切为浮窗'
element('switch-view').setAttribute('aria-label',element('switch-view').title)
document.body.classList.toggle('floating',floating)
updateToolbar()
const moreMenu=element('more')
document.addEventListener('pointerdown',event=>{
  if(moreMenu.open && !event.composedPath().includes(moreMenu))moreMenu.open=false
},{capture:true,passive:true})
moreMenu.addEventListener('click',event=>{
  if(event.target.closest('button')){
    if(moreMenu.contains(document.activeElement))moreMenu.querySelector('summary').focus()
    moreMenu.open=false
  }
})
document.addEventListener('keydown',event=>{
  if(event.key==='Escape' && moreMenu.open){
    moreMenu.open=false
    moreMenu.querySelector('summary').focus()
  }
})
element('switch-view').onmousedown=event=>event.preventDefault()
element('switch-view').onclick=()=>void switchView()
element('close-floating').hidden=!floating
if(floating){
  const controls=document.createElement('div')
  controls.className='window-controls'
  document.body.prepend(controls)
  controls.append(element('switch-view'),element('close-floating'))
}
element('close-floating').onclick=()=>void (async()=>{
  if(editor?.composing){status('请先完成当前中文输入。');return}
  await flush()
  if(writable&&video?.key){
    await call('clearContext')
    await call('releaseDraft',{key:video.key})
  }
  await call('closeFloat')
})().catch(report)
element('takeover').onclick=()=>void (async()=>{
  if(!video)return
  const activeTab=tabId ?? (await chrome.tabs.query({active:true,currentWindow:true}))[0]?.id
  const claim=await call('claimDraft',{key:video.key,takeover:true,tabId:activeTab})
  if(claim.writable && tabId==null)tabId=activeTab
  if(!claim.writable)throw Error(claim.busy?'另一浏览器正在编辑共享资料库。请先在原窗口保存并释放编辑权。':'另一窗口的修改尚未保存。')
  if(pinned){
    setWritable(true)
    await show(video,await getDraft(video.key),undefined,false,claim.state)
    await checkPinned()
  }else await bind(true)
})().catch(report)
element('disarm').onclick=()=>void call('disarm').then(()=>status('已结束本次 KM 采集')).catch(report)
element('arm').onclick=()=>void call('arm',{key:video?.key}).then(()=>status('已恢复本次 KM 采集')).catch(report)
if(sharedLibrary){
  const menu=element('library-menu')
  document.addEventListener('pointerdown', event=>{
    if(menu.open && !event.composedPath().includes(menu))menu.open=false
  },true)
  document.addEventListener('keydown', event=>{
    if(event.key!=='Escape' || event.defaultPrevented || !menu.open)return
    event.preventDefault()
    menu.open=false
    menu.querySelector('summary').focus()
  })
}

if(sharedLibrary && !floating){
  const dialog=element('km-settings-dialog')
  const list=element('km-sites')
  const feedback=element('km-feedback')
  async function renderKMSites(){
    const config=libraryConfig
    const sites=await kmSiteStates()
    list.replaceChildren()
    for(const {origin,granted,active} of sites){
      const row=document.createElement('li')
      const site=new URL(origin).hostname
      const button=document.createElement('button')
      button.type='button'
      button.textContent=active?'停用 KM':granted?'启用 KM':'授权并启用'
      button.setAttribute('aria-label',button.textContent+' '+site)
      button.disabled=!config
      row.append(site,button)
      list.append(row)
      button.onclick=()=>{
        const permission=granted ? Promise.resolve(true) : chrome.permissions.request({origins:[origin]})
        for(const control of list.querySelectorAll('button'))control.disabled=true
        void (async()=>{
          if(!await permission){feedback.textContent='网站访问未授权。';return}
          await call('setKMSite',{origin,enabled:!active})
          feedback.textContent=active?'已停用此网站的 KM 采集。':'已启用此网站的 KM 采集。'
        })().catch(error=>{feedback.textContent=error.message}).finally(()=>void renderKMSites().catch(report))
      }
    }
  }
  element('km-settings').hidden=false
  element('km-settings').onclick=()=>{
    element('library-menu').open=false
    feedback.textContent=libraryConfig?'':'请先设置共享资料库。'
    dialog.showModal()
    void renderKMSites().catch(report)
  }
}

async function startSharedLibrary(){
  libraryConfig=await call('librarySettings')
  updateLibraryBar()
  if(libraryConfig)await bind(true)
}

if(sharedLibrary){
  element('arm').hidden=true
  element('disarm').hidden=true
  element('library-settings').hidden=floating
  const dialog=element('library-config')
  const path=element('library-path')
  const formError=element('library-config-error')
  let choosing=false
  const picker=element('browse-library')
  picker.onclick=()=>void (async()=>{
    if(choosing)return
    choosing=true
    picker.disabled=true
    formError.textContent=''
    try{
      const chosen=await call('chooseLibraryFolder')
      if(chosen && dialog.open)path.value=chosen
    }catch(error){if(dialog.open)formError.textContent=error.message}
    finally{choosing=false;picker.disabled=false}
  })()
  function openSettings(){
    element('more').open=false
    path.value=libraryConfig?.path ?? ''
    formError.textContent=''
    dialog.showModal()
    path.focus()
  }
  element('choose-library').onclick=openSettings
  element('library-settings').onclick=openSettings
  element('cancel-library-config').onclick=()=>dialog.close()
  element('library-config-form').onsubmit=event=>{
    event.preventDefault()
    const submit=element('confirm-library-config')
    if(submit.disabled || choosing)return
    submit.disabled=true
    formError.textContent=''
    void (async()=>{
      try{
        const requested=path.value.trim()
        if(libraryConfig && requested===libraryConfig.path){
          dialog.close()
          return
        }
        if(switching || transferring || capturing || editor?.composing)throw Error('请等当前编辑操作完成后再切换。')
        if(editConflict)throw Error('请先处理当前资料库中未保存的内容。')
        await flush()
        if(writable && video){
          await call('clearContext')
          await call('releaseDraft',{key:video.key})
          setWritable(false)
        }
        await cancelReplay()
        libraryConfig=await call('configureLibrary',{path:requested})
        // Reload after changing roots so the two libraries never share editor
        // history, pending writes, image URLs or the current video draft.
        if(editor){location.reload();return}
        dialog.close()
        updateLibraryBar()
        await bind(true)
      }catch(error){
        if(dialog.open)formError.textContent=error.message
        else report(error)
      }finally{submit.disabled=false}
    })()
  }
  element('retry-library').onclick=()=>element('takeover').click()
  element('release-library').onclick=()=>void (async()=>{
    if(!writable || !video || switching || transferring || capturing || editor?.composing)return
    if(editConflict)throw Error('请先处理未保存的修改。')
    await flush()
    await call('clearContext')
    await call('releaseDraft',{key:video.key})
    setWritable(false)
    element('library-menu').open=false
    status('已释放资料库编辑权。')
  })().catch(report)
  element('retry-library-save').onclick=()=>void (async()=>{
    if(!video || !editor || !editConflict || switching)return
    const claim=await call('claimDraft',{key:video.key,takeover:true})
    if(!claim.writable)throw Error('资料库正在使用，请稍后重试。')
    const latest=await getDraft(video.key)
    if((latest?.revision ?? 0)!==(draft?.revision ?? 0)){
      if(latest?.text!==editor.state.doc.toString()){
        throw Error('磁盘中的笔记已变化。请先复制尚未保存的文字，避免覆盖其他修改。')
      }
      draft=latest
    }
    editConflict=false
    setWritable(true)
    await flush()
    status('已保存')
  })().catch(report)
}
let mediaTimer, mediaCheckGeneration=0
function panelVisible(){
  return !document.hidden && !floatingCollapsed && element('library').hidden
}
function idleProbeDelay(){
  if(replayRequest && pinned)return 1200
  if(!authorized || loadingVideo || !panelVisible() || (editor && !writable))return null
  if(!editor)return null
  if(!offline)return 30000
  return connectionReason==='waiting' ? reconnectDelays[reconnectAttempt] : null
}

function scheduleMediaCheck(delay=idleProbeDelay()){
  clearTimeout(mediaTimer)
  mediaTimer=undefined
  const generation=++mediaCheckGeneration
  if(delay==null || !authorized || !panelVisible())return
  const retry=offline && connectionReason==='waiting' && delay===reconnectDelays[reconnectAttempt]
  mediaTimer=setTimeout(async()=>{
    mediaTimer=undefined
    if(!panelVisible())return
    if(retry)reconnectAttempt++
    try{
      if(replayRequest&&pinned)await checkReplay()
      else await bind()
    }catch(error){report(error)}
    finally{if(generation===mediaCheckGeneration && mediaTimer==null)scheduleMediaCheck()}
  },delay)
}

async function renewEditLease(){
  if(!authorized||!writable||!video||transferring)return
  const key=video.key
  if(!await call('renewDraft',{key,dirty:context().dirty}) && key===video?.key)setWritable(false)
}
let leaseTimer
chrome.tabs.onActivated.addListener(()=>{
  if(floating)return
  navigation++
  loadingVideo=false
  reconnectAttempt=0
  scheduleMediaCheck(0)
})
chrome.tabs.onUpdated.addListener((id,change)=>{
  if(id!==(floating?hostTab:tabId))return
  if(change.status==='loading' || change.url){
    navigation++
    reconnectAttempt=0
    if(editor)setOffline(true)
    if(change.status==='loading'){loadingVideo=true;scheduleMediaCheck(null);return}
  }
  if(change.status==='complete')loadingVideo=false
  if(!loadingVideo && (change.url || change.status==='complete'))scheduleMediaCheck(100)
})
chrome.tabs.onRemoved?.addListener(id=>{
  if(id!==tabId)return
  navigation++
  loadingVideo=false
  reconnectAttempt=0
  scheduleMediaCheck(null)
  if(editor)setOffline(true,'unavailable')
})
document.addEventListener('visibilitychange',()=>{
  updateImageVisibility()
  if(!document.hidden){
    if(!element('library').hidden)void refreshIndex().catch(report)
    void renewEditLease().catch(report)
    scheduleMediaCheck(0)
  }else scheduleMediaCheck()
})
scheduleMediaCheck()
if(floating){
  window.addEventListener('message',event=>{
    if(event.source!==window.parent||!authorized||event.data?.type!=='tsnotesCapture.visibility')return
    floatingCollapsed=event.data.collapsed===true
    updateImageVisibility()
    scheduleMediaCheck(floatingCollapsed?idleProbeDelay():0)
  })
  window.addEventListener('message',function mount(event){
    if(event.source!==window.parent || event.data?.type!=='tsnotesCapture.mount' || typeof event.data.token!=='string')return
    void call('claimFloat',{token:event.data.token}).then(result=>{
      window.removeEventListener('message',mount)
      authorized=true
      hostTab=result.tabId
      document.body.hidden=false
      scheduleMediaCheck()
      return sharedLibrary ? startSharedLibrary() : bind(true)
    }).catch(report)
  })
}else{
  authorized=true
  document.body.hidden=false
  void (sharedLibrary ? startSharedLibrary() : bind()).catch(report)
}
window.addEventListener('pagehide',()=>{
  unmountNoteNavigation?.()
  clearTimeout(imageIdleTimer)
  resetImages()
  clearTimeout(mediaTimer)
  clearInterval(leaseTimer)
  leaseTimer=undefined
  mediaCheckGeneration++
  if(writable&&video)void flush().then(()=>call('releaseDraft',{key:video.key})).catch(()=>{})
})
