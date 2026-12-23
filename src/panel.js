import { EditorState,Prec,StateEffect,Transaction } from '@codemirror/state'
import { EditorView,keymap,Decoration,WidgetType,ViewPlugin } from '@codemirror/view'
import { defaultKeymap,history,historyField,historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { foldService,codeFolding,foldCode,unfoldCode,foldAll,unfoldAll,foldedRanges,foldState } from '@codemirror/language'
import { makeExport } from './export.js'
import { outline } from './outline.js'
import { captionAt,captionTimestampChange,figureAt,remainingFigureParts,blankAfterFigure } from './figure.js'

import { convertSelection, pasteTimestampText, typedTimestamps } from './timestamp-editor.js'
import { timestamp } from './domain.js'

const floating=window.parent!==window
const clientId=crypto.randomUUID()
let authorized=!floating
let hostTab
let writable=false
let transferring=false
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
  }
}
let tabId, video, draft, editor, binding=0, offline=false, timer, navigation=0
let saving=Promise.resolve()
let unsavedSince=0
const imageRefresh=StateEffect.define()
const assetUrls=new Map()
const unavailableImages=new Set()
let visibleImages=new Set(), imageBytes=0, imageTimer, loadingImages=false
let editVersion=0
let lastPosition=null
let internal=false
let enteringPosition=null
let editConflict=false
let inheritedScroll
let floatingCollapsed=false
let pinned=false, replayRequest, readyRequest, replaying=false, handoffTab
const editorSnapshots=new Map()

async function call(type,parameters={}) {
  const response=await chrome.runtime.sendMessage({type,tabId,clientId,...parameters})
  if (!response || response.error) throw Error(response?.error || '当前标签页尚未激活。请点击该页工具栏的扩展图标。')
  return response.data
}
const getDraft=key=>call('getDraft',{key})
const listDrafts=()=>call('listDrafts')
const removeDraft=(key,revision)=>call('removeDraft',{key,revision})
const saveDraft=(draft,revision)=>call('saveDraft',{key:draft.key,draft,revision})
async function imagesFor(key,ids){
  const images=await call('imagesFor',{key,ids})
  return images.map(image=>({...image,blob:new Blob([Uint8Array.from(atob(image.base64),char=>char.charCodeAt(0))],{type:image.mime})}))
}
function resetImages(){
  clearTimeout(imageTimer)
  imageTimer=null
  for(const {url} of assetUrls.values())URL.revokeObjectURL(url)
  assetUrls.clear()
  unavailableImages.clear()
  visibleImages=new Set()
  imageBytes=0
}

function requestVisibleImages(ids){
  visibleImages=ids
  if(loadingImages || imageTimer || !ids.size)return
  if(![...ids].some(id=>!assetUrls.has(id)&&!unavailableImages.has(id)))return
  imageTimer=setTimeout(()=>{
    imageTimer=null
    void loadVisibleImages()
  },0)
}

async function loadVisibleImages(){
  if(!editor || !video || floatingCollapsed || document.hidden || !element('library').hidden)return
  const view=editor
  const generation=binding
  const ids=[...visibleImages].filter(id=>!assetUrls.has(id)&&!unavailableImages.has(id)).slice(0,4)
  if(!ids.length)return
  loadingImages=true
  try{
    const images=await imagesFor(video.key,ids)
    if(view!==editor||generation!==binding)return
    const found=new Set()
    for(const image of images){
      found.add(image.id)
      assetUrls.set(image.id,{url:URL.createObjectURL(image.blob),size:image.blob.size})
      imageBytes+=image.blob.size
    }
    for(const id of ids)if(!found.has(id))unavailableImages.add(id)
    view.dispatch({effects:imageRefresh.of(null)})
    trimImages()
  }catch(error){
    if(view===editor){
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
  return editor === view && writable && !transferring && !committingCapture && !editConflict && !view.composing && element('library').hidden
}

function setWritable(value) {
  if(writable!==value)publishedContext=null
  writable=value
  document.body.classList.toggle('read-only',!value || transferring)
  element('takeover').hidden=value
  updateToolbar()
}
function updateToolbar(){
  const inLibrary=!element('library').hidden
  const canEdit=!!editor && writable && !transferring && !inLibrary
  for(const id of ['timestamp','shot','new-shot','new-shot-menu','switch-view']){
    element(id).disabled=!canEdit || offline
  }
  element('convert-time').disabled=!canEdit || editConflict
  for(const id of ['fold','fold-all','unfold','takeover','export','export-tsnotes']){
    element(id).disabled=inLibrary || !editor
  }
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
function report(error){status(error.message ?? String(error))}
function context(){
  let position=lastPosition
  if (editor && position!=null) {
    const doc=editor.state.doc
    const item=bulletFor(doc,doc.lineAt(Math.min(position,doc.length)).number)
    if (item) foldedRanges(editor.state).between(item.to,item.to,(from)=>{
      if (from===item.to) position=null
    })
  }
  return {key:video?.key,revision:draft?.revision ?? 0,position,focused:editor?.hasFocus ?? false,dirty:!!editor && editor.state.doc.toString()!==(draft?.text ?? '- ')}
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
  if(!previous || previous.key!==next.key || previous.dirty!==next.dirty || previous.revision!==next.revision)transmit()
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
    catch(error) { editConflict=true; report(error); throw error }
    draft=updated
    if(version===editVersion){status('已保存');publishContext()}
  })
  return saving
}

function setOffline(value){
  offline=value
  updateToolbar()
  element('video-mismatch').hidden=!value
  if(value)publishedContext=null
}

async function cancelReplay(){
  const request=replayRequest
  replayRequest=null
  if(request)await call('cancelReplay',{request})
}

async function startReplay(ms){
  if(!video || switching || transferring || capturing || editor?.composing)return
  const key=video.key
  const request=crypto.randomUUID()
  replayRequest=request
  const oldTab=tabId
  try{
    await flush()
    if(replayRequest!==request||video?.key!==key)return
    if(!pinned && !offline && ms!=null){
      const result=await call('seek',{tabId:oldTab,key,ms})
      if(replayRequest===request && result.playing===false)status('已定位，请在视频页点击播放。')
      if(replayRequest===request)replayRequest=null
      return
    }
    pinned=true
    setOffline(true)
    status('正在查找对应视频…')
    await call('beginReplay',{request,key,ms})
    if(replayRequest===request){
      readyRequest=request
      await checkReplay()
      scheduleMediaCheck()
    }
  }catch(error){
    if(replayRequest===request){replayRequest=null;report(error)}
  }
}

async function checkReplay(){
  if(!replayRequest||readyRequest!==replayRequest||replaying)return
  const request=replayRequest
  replaying=true
  try{
    const result=await call('checkReplay',{request})
    if(request!==replayRequest)return
    if(result.state==='waiting'){status('等待对应视频就绪…');return}
    if(result.state==='activate'){status('请点击目标标签页工具栏上的 TSNotes Capture 图标，随后继续跳转。');return}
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
    if(request===replayRequest || !replayRequest){replayRequest=null;report(error)}
  }finally{replaying=false}
}

async function checkPinned(){
  if(!pinned||!video||switching||transferring)return
  const key=video.key
  const observed=navigation
  const active=floating ? {id:hostTab} : (await chrome.tabs.query({active:true,currentWindow:true}))[0]
  const result=active?.id==null ? null : await call('probe',{tabId:active.id}).catch(()=>null)
  if(observed!==navigation||key!==video?.key||replayRequest||!pinned)return
  const matches=result?.identity.key===key
  const wasOffline=offline
  setOffline(!matches)
  if(matches){
    video.duration=result.identity.duration
    tabId=active.id
    if(writable && wasOffline){
      await call('arm',{automatic:true,key})
      publishContext()
    }
  }
}

async function selectDraft(item){
  if(switching||transferring||capturing||editor?.composing)throw Error('请先完成当前编辑再切换草稿。')
  switching=true
  try{
    navigation++
    await cancelReplay()
    await flush()
    if(editConflict)throw Error('请先处理当前草稿的保存冲突。')
    if(writable&&video?.key&&video.key!==item.key){
      rememberEditor(video.key)
      await call('clearContext')
      await call('releaseDraft',{key:video.key})
    }
    const claim=await call('claimDraft',{key:item.key})
    pinned=true
    setOffline(true)
    setWritable(claim.writable)
    if(video?.key!==item.key)await show(item,await getDraft(item.key),undefined,false,claim.state ?? editorSnapshots.get(item.key))
    toggleIndex(false)
    status(claim.writable?'已打开草稿':'草稿正在另一窗口编辑')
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

function bulletFor(doc,number){
  for(let n=number;n>0;n--){
    const line=doc.line(n)
    if(/^\s*- /.test(line.text))return line
  }
  return null
}
const indentation=line=>line.text.match(/^\s*/)[0].length
function hasChildren(doc,bullet){
  for(let i=bullet.number+1;i<=doc.lines;i++){
    const next=doc.line(i)
    if(next.text.trim())return indentation(next)>indentation(bullet)
  }
  return false
}
function subtreeEnd(doc,bullet){
  const indent=indentation(bullet)
  let last=bullet
  for(let n=bullet.number+1;n<=doc.lines;n++){
    const line=doc.line(n)
    if(line.text.trim()&&indentation(line)<=indent)break
    if(line.text.trim())last=line
  }
  return last
}
function newLine(view,soft=false){
  if(view.composing)return false
  const {doc,selection}=view.state
  const cursor=selection.main.head
  const line=doc.lineAt(cursor)
  const bullet=bulletFor(doc,figureAt(doc,cursor)?.start ?? line.number)
  if(!bullet)return false
  const indent=indentation(bullet)
  const end=subtreeEnd(doc,bullet)
  if(soft){
    const figure=figureAt(doc,cursor)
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

async function show(identity,stored,cursor,focus=false,restored){
  binding++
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
  if(!identity){updateToolbar();return}
  const doc=stored?.text ?? '- '
  const extensions=[markdown(),history(),typedTimestamps(()=>video,()=>editor && canConvert(editor)),previews,EditorView.lineWrapping,codeFolding(),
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
      if(event.key!=='Enter'||!event.altKey||event.metaKey||event.ctrlKey||event.shiftKey)return false
      if(event.isComposing||view.composing||event.keyCode===229)return false
      if(!event.repeat)void command('newBulletWithScreenshot')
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
    EditorState.changeFilter.of(transaction=>!transaction.docChanged || internal || (writable && !transferring && !committingCapture)),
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
    ])),keymap.of([...historyKeymap,...defaultKeymap]),
    EditorView.updateListener.of(update=>{
      if(internal)return
      if(update.selectionSet||update.docChanged){
        inheritedScroll=undefined
        lastPosition=update.state.selection.main.head
        updateConversionLabel()
      }
      if(update.docChanged){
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
  state ??= EditorState.create({doc,selection:{anchor:Math.min(cursor ?? doc.length,doc.length)},extensions})
  const canRestore=restored?.editor?.doc===doc && restored.revision===(stored?.revision ?? 0)
  const scrollTo=canRestore && Number.isInteger(restored.anchor)
    ? EditorView.scrollIntoView(restored.anchor,{y:'start',yMargin:Math.min(restored.offset,Math.max(0,element('editor').clientHeight-32))})
    : undefined
  editor=new EditorView({parent:element('editor'),state,scrollTo})
  updateToolbar()
  inheritedScroll=scrollTo ? {anchor:restored.anchor,offset:restored.offset} : undefined
  // A second handoff can happen before the first layout has measured every line.
  const clearScrollAnchor=()=>{inheritedScroll=undefined}
  for(const type of ['wheel','touchmove','pointerdown']){
    editor.scrollDOM.addEventListener(type,clearScrollAnchor,{passive:true})
  }
  if(focus || (canRestore && restored.focused))editor.focus()
}

let switching=false, pendingBind=false
async function bind(force=false){
  if(force && switching){pendingBind=true;return}
  if(!authorized || switching || transferring || pinned || capturing || editConflict)return
  switching=true
  const observed=navigation
  try{
    const active=floating ? {id:hostTab} : (await chrome.tabs.query({active:true,currentWindow:true}))[0]
    if(active?.id==null)return
    const oldId=tabId
    let result
    try {
      result=await chrome.runtime.sendMessage({type:'probe',tabId:active.id})
      if(result?.error)throw Error(result.error)
    } catch(error){
      if(oldId!==active.id || !editor)status(error.message)
      if(editor)setOffline(true)
      return
    }
    if(observed!==navigation || !result?.data)return
    if(!force && oldId===active.id && video?.key===result.data.identity.key){
      video.duration=result.data.identity.duration
      setOffline(false)
      return
    }
    await flush()
    if(observed!==navigation||pinned)return
    const identity=result.data.identity
    if(writable&&video?.key&&video.key!==identity.key){
      rememberEditor(video.key)
      await call('clearContext')
      await call('releaseDraft',{key:video.key})
    }
    tabId=active.id
    const claim=await call('claimDraft',{key:identity.key})
    setOffline(false)
    setWritable(claim.writable)
    await show(identity,await getDraft(identity.key),undefined,false,claim.state ?? editorSnapshots.get(identity.key))
    if(writable){
      await call('arm',{automatic:true,key:identity.key})
      publishContext()
    }
    status(writable ? (draft?'已恢复草稿':'可开始记录') : '草稿正在另一窗口编辑')
    scheduleMediaCheck()
    if(!floating && claim.state)await call('closeFloat')
  } finally {
    switching=false
    if(pendingBind){pendingBind=false;void bind(true).catch(report)}
  }
}
let capturing=false, committingCapture=false
async function command(action){
  if(capturing)return
  capturing=true
  try{
    if(!writable||transferring||!video||offline||replayRequest||switching||editConflict||editor?.composing)throw Error('请先绑定当前视频。')
    const previous=editor
    const key=video.key
    const sourceTab=tabId
    const focused=enteringPosition?.focused ?? previous.hasFocus
    const position=enteringPosition ? enteringPosition.position : context().position
    const initialDoc=previous.state.doc
    enteringPosition=null
    await flush()
    const caption=action==='insertTimestamp' && position!=null && captionAt(initialDoc,position)
    const unchanged=()=>previous===editor && initialDoc===previous.state.doc && video?.key===key && tabId===sourceTab && writable && !offline
    if(!unchanged())throw Error('编辑位置已变化，请重试。')
    if(caption){
      const {ms}=await call('sampleTime',{key})
      if(!unchanged()||previous.composing||previous.state.selection.main.head!==position)throw Error('图注已变化，请重新插入时间戳。')
      const changes=captionTimestampChange(initialDoc,caption,timestamp(ms))
      previous.dispatch({changes,userEvent:'input.capture'})
      if(focused)previous.focus()
      await flush()
    }else{
      // Keep the saved editor revision stable while the worker commits the attachment.
      committingCapture=true
      const result=await call('command',{action,key,pause:element('pause').value,context:{...context(),position,focused}})
      if(previous===editor && result?.revision)await applyCapture(result)
    }
  }catch(error){report(error)}
  finally{enteringPosition=null;capturing=false;committingCapture=false}
}
chrome.runtime.onMessage.addListener(message=>{
  if(message?.type==='captureMediaChanged'){
    if(authorized && Number.isInteger(message.tabId) && (!floating || message.tabId===hostTab)){
      scheduleMediaCheck(100,true)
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
  if(view!==editor||video?.key!==key||view.state.doc!==initialDoc)throw Error('插入位置已变化，请重新粘贴。')
  await flush()
  await call('pasteImage',{key,position,image:canvas.toDataURL('image/webp',0.92),revision:draft?.revision ?? 0})
}

async function exportDraft(key,formal=false){
  const stored=await getDraft(key)
  if(!stored)throw Error('还没有可导出的草稿。')
  const contents=await makeExport(stored,await imagesFor(key),formal)
  const url=URL.createObjectURL(new Blob([contents],{type:'application/zip'}))
  const link=document.createElement('a')
  link.href=url
  link.download='tsnotes-capture.zip'
  link.click()
  setTimeout(()=>URL.revokeObjectURL(url),10000)
}
let indexRefresh=0, searchTimer
async function refreshIndex(){
  const request=++indexRefresh
  const filter=element('search').value.toLowerCase()
  const drafts=(await listDrafts()).filter(item=>(item.title+'\n'+item.text).toLowerCase().includes(filter)).sort((a,b)=>b.updated-a.updated)
  if(request!==indexRefresh)return
  const rows=document.createDocumentFragment()
  const counts=await Promise.all(drafts.map(async item=>{
    const references=new Set([...item.text.matchAll(/!\[\[([a-f\d-]+\.webp)\]\]/gi)].map(match=>match[1]))
    if(!references.size)return 0
    return (await call('imageKeysFor',{key:item.key})).filter(id=>references.has(id)).length
  }))
  if(request!==indexRefresh)return
  for(const [index,item] of drafts.entries()){
    const row=document.createElement('li')
    const count=counts[index]
    row.append(item.title+' · '+new URL(item.url).hostname+' · '+count+' 张图 · '+new Date(item.updated).toLocaleString(),document.createElement('br'))
    const itemButton=(title,action)=>{
      const button=document.createElement('button')
      button.textContent=title
      button.onclick=()=>void action().catch(report)
      row.append(button)
    }
    itemButton('编辑',()=>selectDraft(item))
    itemButton('打开视频',async()=>{await selectDraft(item);await startReplay()})
    itemButton('导出',()=>exportDraft(item.key))
    itemButton('删除',async()=>{
      if(!confirm('删除该草稿及其截图？'))return
      const claim=await call('claimDraft',{key:item.key})
      if(!claim.writable)throw Error('草稿正在另一窗口编辑。')
      await removeDraft(item.key,item.revision)
      if(video?.key!==item.key)await call('releaseDraft',{key:item.key})
      if(video?.key===item.key)await show(video,undefined)
      await refreshIndex()
    })
    rows.append(row)
  }
  element('drafts').replaceChildren(rows)
}
function toggleIndex(visible){
  element('library').hidden=!visible
  element('capture').hidden=visible
  const index=element('index')
  index.title=visible?'返回笔记':'草稿索引'
  index.setAttribute('aria-label',index.title)
  index.setAttribute('aria-expanded',String(visible))
  index.querySelector('use').setAttribute('href',visible?'#icon-back':'#icon-drafts')
  element('more').open=false
  enteringPosition=null
  updateToolbar()
  if(visible){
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
element('open-video').onclick=()=>void startReplay()
element('follow-video').onclick=()=>void (async()=>{
  if(switching||transferring||capturing||editor?.composing)return
  await flush()
  await cancelReplay()
  pinned=false
  await bind(true)
})().catch(report)
function scheduleSearch(){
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
element('more').addEventListener('click',event=>{
  if(event.target.closest('button')){
    if(element('more').contains(document.activeElement))element('more').querySelector('summary').focus()
    element('more').open=false
  }
})
document.addEventListener('keydown',event=>{
  if(event.key==='Escape' && element('more').open){
    element('more').open=false
    element('more').querySelector('summary').focus()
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
  const claim=await call('claimDraft',{key:video.key,takeover:true})
  if(!claim.writable)throw Error('另一窗口的修改尚未保存。')
  if(pinned){
    setWritable(true)
    await show(video,await getDraft(video.key),undefined,false,claim.state)
    await checkPinned()
  }else await bind(true)
})().catch(report)
element('disarm').onclick=()=>void call('disarm').then(()=>status('已结束本次 KM 采集')).catch(report)
element('arm').onclick=()=>void call('arm',{key:video?.key}).then(()=>status('已恢复本次 KM 采集')).catch(report)
let mediaTimer, mediaCheckGeneration=0
function idleProbeDelay(){
  if(replayRequest && pinned)return 1200
  if(!authorized || (editor && !writable))return null
  return document.hidden || floatingCollapsed || !element('library').hidden ? 30000 : 6500
}

function scheduleMediaCheck(delay=idleProbeDelay(),wakeForEvent=false){
  clearTimeout(mediaTimer)
  const generation=++mediaCheckGeneration
  if(delay==null)return
  mediaTimer=setTimeout(async()=>{
    try{
      if(replayRequest&&pinned)await checkReplay()
      else if(document.hidden||floatingCollapsed||!element('library').hidden){
        // Keep the editor on the current draft while its interface is hidden.
      }else if(pinned)await checkPinned()
      else if(wakeForEvent||!editor||writable)await bind()
    }catch(error){report(error)}
    finally{if(generation===mediaCheckGeneration)scheduleMediaCheck()}
  },delay)
}

async function renewEditLease(){
  if(!authorized||!writable||!video||transferring)return
  const key=video.key
  if(!await call('renewDraft',{key,dirty:context().dirty}) && key===video?.key)setWritable(false)
}
setInterval(()=>void renewEditLease().catch(report),4000)
chrome.tabs.onActivated.addListener(()=>{
  if(floating)return
  navigation++
  if(!pinned)void bind().catch(report)
  else if(!replayRequest)void checkPinned().catch(report)
})
chrome.tabs.onUpdated.addListener((id,change)=>{
  if(id===(floating?hostTab:tabId) && (change.url || change.status==='complete'))scheduleMediaCheck(100)
})
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden){
    requestVisibleImages(visibleImages)
    void renewEditLease().catch(report)
    scheduleMediaCheck(0)
  }else scheduleMediaCheck()
})
scheduleMediaCheck()
if(floating){
  window.addEventListener('message',event=>{
    if(event.source!==window.parent||!authorized||event.data?.type!=='tsnotesCapture.visibility')return
    floatingCollapsed=event.data.collapsed===true
    if(!floatingCollapsed)requestVisibleImages(visibleImages)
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
      return bind(true)
    }).catch(()=>{})
  })
}else{
  authorized=true
  document.body.hidden=false
  void bind().catch(report)
}
window.addEventListener('pagehide',()=>{
  resetImages()
  clearTimeout(mediaTimer)
  mediaCheckGeneration++
  if(writable&&video)void flush().then(()=>call('releaseDraft',{key:video.key})).catch(()=>{})
})
