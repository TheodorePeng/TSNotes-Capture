// The document only receives the window controls. Notes render in an extension frame.
let floating
const extensionOrigin = ()=>chrome.runtime.getURL('').replace(/\/$/,'')

export function hideFloating() {
  floating?.remove()
  floating = undefined
}

export function setFloatingTitle(title){floating?.setTitle(title)}

export function openFloating(token, bounds) {
  hideFloating()
  const host = document.createElement('div')
  const root = host.attachShadow({mode:'closed'})
  host.style.setProperty('all','initial','important')
  host.style.setProperty('position','fixed','important')
  host.style.setProperty('z-index','2147483647','important')
  const css = document.createElement('style')
  css.textContent = `
    :host { color-scheme:light dark }
    section { position:relative; box-sizing:border-box; height:100%; display:flex; flex-direction:column; overflow:hidden;
      background:Canvas; color:CanvasText; border:1px solid #8888; border-radius:10px;
      box-shadow:0 8px 32px #0005; font:13px system-ui,sans-serif }
    header { position:absolute; z-index:1; inset:0 58px auto 0; display:flex; align-items:center; gap:8px; height:32px; box-sizing:border-box; padding:0 5px; cursor:move; user-select:none; touch-action:none }
    strong { flex:1; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; font-weight:600 }
    button { cursor:pointer; font:inherit; color:inherit; background:Canvas; border:0; border-radius:4px; min-width:24px; height:26px }
    iframe { width:100%; flex:1; min-height:0; border:0; background:Canvas }
    .handle { height:18px; width:28px; align-self:flex-end; user-select:none; color:GrayText; cursor:nwse-resize; touch-action:none; text-align:right; padding-right:4px }
    [hidden] { display:none!important }
  `
  const surface = document.createElement('section')
  surface.setAttribute('aria-label','TSNotes Capture 悬浮窗口')
  const header = document.createElement('header')
  const title = document.createElement('strong')
  title.textContent = '等待视频'
  title.tabIndex=0
  const minimize = document.createElement('button')
  minimize.type='button'
  minimize.textContent='收起'
  const frame = document.createElement('iframe')
  frame.title='TSNotes Capture 笔记'
  frame.src = chrome.runtime.getURL('panel.html')
  frame.addEventListener('load',()=>{
    frame.contentWindow?.postMessage({type:'tsnotesCapture.mount',token},extensionOrigin())
  },{once:true})
  const handle = document.createElement('div')
  handle.className='handle'
  handle.textContent='◢'
  handle.title='拖动调整大小'
  header.append(title,minimize)
  surface.append(header,frame,handle)
  root.append(css,surface)
  let rect = bounds ?? {x:innerWidth-438,y:70,w:418,h:620}
  let minimized = false
  const clamp=(n,lo,hi)=>Math.min(Math.max(n,lo),hi)
  function render() {
    const w=clamp(rect.w,Math.min(300,innerWidth),innerWidth)
    const h=clamp(rect.h,Math.min(240,innerHeight),innerHeight)
    rect={x:clamp(rect.x,0,innerWidth-w),y:clamp(rect.y,0,innerHeight-(minimized?34:h)),w,h}
    for(const [prop,value] of Object.entries({left:rect.x,top:rect.y,width:w,height:minimized?34:h})){
      host.style.setProperty(prop,value+'px','important')
    }
  }
  function remember(){
    void chrome.runtime.sendMessage({type:'floatBounds',bounds:rect}).catch(()=>{})
  }
  minimize.onclick=()=>{
    minimized=!minimized
    frame.hidden=minimized
    frame.contentWindow?.postMessage({type:'tsnotesCapture.visibility',collapsed:minimized},extensionOrigin())
    handle.hidden=minimized
    header.style.right=minimized?'0':'58px'
    minimize.textContent=minimized?'展开':'收起'
    render()
  }
  function pointer(element,resize){
    element.addEventListener('pointerdown',event=>{
      if(event.button!==0 || event.target.closest('button'))return
      event.preventDefault()
      const initial={...rect}
      const x=event.clientX,y=event.clientY
      element.setPointerCapture(event.pointerId)
      element.onpointermove=move=>{
        const dx=move.clientX-x,dy=move.clientY-y
        rect=resize ? {...initial,w:Math.min(innerWidth-initial.x,initial.w+dx),h:Math.min(innerHeight-initial.y,initial.h+dy)} : {...initial,x:initial.x+dx,y:initial.y+dy}
        render()
      }
    })
    element.addEventListener('lostpointercapture',()=>{
      element.onpointermove=null
      remember()
    })
  }
  pointer(header,false)
  pointer(handle,true)
  const resizeObserver = new ResizeObserver(render)
  resizeObserver.observe(document.documentElement)
  floating={setTitle(value){
    title.title=value
    title.textContent=value.replace(/\.(mp4|mov|webm|mkv|m4v|avi|flv)$/i,'')
  },remove(){resizeObserver.disconnect();host.remove()}}
  render()
  document.documentElement.append(host)
}
