import { openFloating, hideFloating, setFloatingTitle } from './floating.js'
import { videoIdentity } from './domain.js'
import { CommandError, commandEvent, externalRequest, replyCodes, resultEvent } from './bridge.js'

if (!globalThis.tsnotesCaptureInstalled) {
  globalThis.tsnotesCaptureInstalled = true
  let lastKey, lastSource, pendingSwitch
  function target() {
    const visible = [...document.querySelectorAll('video')].filter(video=>video.getClientRects().length && video.readyState >= 2 && video.videoWidth)
    const playing = visible.filter(video=>!video.paused)
    let video = playing.length === 1 ? playing[0] : visible.length === 1 ? visible[0] : null
    // Bilibili may keep a second, much smaller preview video mounted alongside
    // the main player. Identify a clear size difference before controlling it.
    if(visible.length>1 && /(^|\.)bilibili\.com$/.test(location.hostname)){
      const sizes=visible.map(candidate=>{
        const {width,height}=candidate.getBoundingClientRect()
        return {candidate,area:width*height}
      }).sort((a,b)=>b.area-a.area)
      if(sizes[0].area>0 && sizes[0].area>=4*sizes[1].area)video=sizes[0].candidate
    }
    if (!video) throw new CommandError('video_not_ready','请等待视频就绪，或只保留一个目标播放器。')
    if (video.mediaKeys) throw new CommandError('protected_video','受保护的视频无法采集。')
    const identity = videoIdentity(location.href, video.currentSrc, document.title)
    if (!identity) throw Error('无法确定此视频的稳定身份。')
    if (lastKey && lastKey !== identity.key && lastSource === video.currentSrc && /(^|\.)baidu\.com$/.test(location.hostname)) {
      pendingSwitch ??= {key:lastKey, source:lastSource}
    }
    if (pendingSwitch?.source === video.currentSrc && pendingSwitch.key !== identity.key) {
      throw new CommandError('target_changed','正在切换视频，等待新播放器就绪。')
    }
    pendingSwitch = undefined
    lastKey = identity.key
    lastSource = video.currentSrc
    if (Number.isFinite(video.duration)) identity.duration = video.duration
    return {video, identity}
  }
  async function run(message) {
    if(message.expectedUrl && message.expectedUrl!==location.href)throw new CommandError('target_changed','网页已切换。')
    if(message.action==='floatTitle'){setFloatingTitle(message.title);return true}
    if(message.action==='closeFloat'){hideFloating();return true}
    const {video,identity} = target()
    if (message.key && message.key !== identity.key) throw new CommandError('target_changed','当前视频已切换。')
    if(message.action==='openFloat'){
      openFloating(message.token,message.bounds)
      return true
    }
    if(message.action === 'probe' && message.identityOnly)return {identity}
    let ms = Math.round(video.currentTime*1000)
    if (!Number.isFinite(ms)) throw Error('播放器时间不可用。')
    if (message.action === 'seek') {
      const source=video.currentSrc
      const seconds=message.ms/1000
      if(!Number.isFinite(seconds)||seconds<0||(Number.isFinite(video.duration)&&seconds>video.duration)){
        throw new CommandError('seek_unavailable','此时间戳超出当前视频范围。')
      }
      const checkSource=()=>{
        if(video.currentSrc!==source || target().identity.key!==identity.key){
          throw new CommandError('target_changed','定位期间视频已切换。')
        }
      }
      video.currentTime=seconds
      if(video.seeking){
        await new Promise(resolve=>{
          const done=()=>{
            clearTimeout(timeout)
            video.removeEventListener('seeked',done)
            resolve()
          }
          const timeout=setTimeout(done,2500)
          video.addEventListener('seeked',done)
        })
      }
      checkSource()
      const located=Math.round(video.currentTime*1000)
      if(video.seeking||!Number.isFinite(located)||Math.abs(located-message.ms)>1000){
        throw new CommandError('seek_unavailable','播放器未能定位到该时间，请重试。')
      }
      let playing
      let timeout
      try{
        playing=await Promise.race([
          video.play().then(()=>!video.paused),
          new Promise(resolve=>{timeout=setTimeout(()=>resolve(!video.paused),1000)})
        ])
      }catch{playing=!video.paused}
      finally{clearTimeout(timeout)}
      checkSource()
      return {identity,ms:located,playing}
    }
    if (message.action === 'togglePlayback') {
      if (video.paused) await video.play()
      else video.pause()
    }
    if (message.action === 'step') video.currentTime = Math.max(0,(ms + message.ms)/1000)
    if (!['captureScreenshot','newBulletWithScreenshot'].includes(message.action)) return {identity,ms}
    const canvas = document.createElement('canvas')
    canvas.width = Math.min(video.videoWidth,1600)
    canvas.height = Math.round(canvas.width * video.videoHeight / video.videoWidth)
    const context = canvas.getContext('2d')
    if (!context) throw Error('无法创建截图画布。')
    ms = Math.round(video.currentTime * 1000)
    context.drawImage(video,0,0,canvas.width,canvas.height)
    const image = canvas.toDataURL('image/webp',0.92)
    if (target().identity.key !== identity.key) throw Error('截图期间切换了视频。')
    if (message.pause === true) video.pause()
    return {identity,ms,image}
  }
  chrome.runtime.onMessage.addListener((message,sender,reply)=>{
    if (sender.id!==chrome.runtime.id || message?.type!=='media') return
    run(message).then(data=>reply({data}),error=>{
      const blocked=error.name==='SecurityError'
      reply({code:blocked?'frame_unavailable':error.code,error:blocked?'站点限制直接取帧，未保存截图。':error.message})
    })
    return true
  })
  const announceMediaChange=()=>chrome.runtime.sendMessage({type:'captureMediaChanged'}).catch(()=>{})
  for(const name of ['loadeddata','emptied'])document.addEventListener?.(name,event=>{
    if(event.target?.tagName==='VIDEO')void announceMediaChange()
  },true)
  window.addEventListener('popstate',announceMediaChange)
  window.addEventListener('hashchange',announceMediaChange)
  if(typeof TSNOTES_SHARED_LIBRARY==='undefined' || !TSNOTES_SHARED_LIBRARY)window.addEventListener(commandEvent,event=>{
    const request=externalRequest(event.detail,location.href)
    if(!request)return
    function reply(ok,code){
      window.dispatchEvent(new CustomEvent(resultEvent,{detail:{
        requestId:request.requestId,ok,code:replyCodes.has(code)?code:'command_failed'
      }}))
    }
    if(!request.message){reply(false,request.code);return}
    chrome.runtime.sendMessage(request.message).then(result=>{
      reply(!!result?.data,result?.code)
    }).catch(()=>reply(false,'extension_unavailable'))
  },true)
}
