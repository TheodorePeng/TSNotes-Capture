import { CommandError } from './bridge.js'
import { kmVideoOrigins, optionalVideoOrigin } from './replay.js'
import { librarySettings } from './shared-store.js'

const alarm='tsnotes-km-reconnect'
const actions=['status','insertTimestamp','captureScreenshot']

export async function kmSiteStates(){
  const {kmDisabledOrigins=[]}=await chrome.storage.local.get('kmDisabledOrigins')
  const disabled=new Set(kmDisabledOrigins)
  return Promise.all(kmVideoOrigins.map(async origin=>{
    const granted=await chrome.permissions.contains({origins:[origin]})
    return {origin,granted,active:granted && !disabled.has(origin)}
  }))
}

export async function kmTab(target){
  const settings=await librarySettings()
  if(!settings)throw new CommandError('library_required','请先设置 TSNotes Capture 资料库。')
  const {kmDisabledOrigins=[]}=await chrome.storage.local.get('kmDisabledOrigins')
  const [tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true})
  if(!tab?.url || !(await chrome.windows.get(tab.windowId)).focused){
    throw new CommandError('inactive_tab','请将已授权的网站视频切到前台。')
  }
  const origin=optionalVideoOrigin(tab.url)
  if(!origin || kmDisabledOrigins.includes(origin) ||
     !await chrome.permissions.contains({origins:[origin]})){
    throw new CommandError('access_required','请在 TSNotes Capture 设置中为当前网站启用 KM 采集。')
  }
  if(target && (Date.now()>target.expires || tab.id!==target.id || tab.url!==target.url || target.library!==settings.id || target.path!==settings.path)){
    throw new CommandError('target_changed','视频或资料库已切换，请重新采集。')
  }
  return {id:tab.id,url:tab.url,library:settings.id,path:settings.path}
}

export function startKMBridge(handle){
  let port, revision=0
  async function refresh(){
    const version=++revision
    const settings=await librarySettings()
    const enabled=settings && (await kmSiteStates()).some(site=>site.active)
    if(version!==revision)return
    if(!enabled){
      port?.disconnect()
      port=undefined
      void chrome.alarms.clear(alarm)
      return
    }
    if(!await chrome.alarms.get(alarm))await chrome.alarms.create(alarm,{periodInMinutes:1})
    if(version!==revision || port)return
    const connection=chrome.runtime.connectNative('com.peng.tsnotes_capture')
    port=connection
    connection.onDisconnect.addListener(()=>{
      void chrome.runtime.lastError
      if(port===connection)port=undefined
    })
    connection.onMessage.addListener(message=>{
      if(message?.km==='error'){connection.disconnect();if(port===connection)port=undefined;return}
      if(message?.km!=='request' || !actions.includes(message.action) ||
         !/^[a-f\d-]{36}$/i.test(message.requestId ?? '') || !Number.isFinite(message.expires))return
      const reply=(code,detail)=>{
        if(port===connection)connection.postMessage({km:'result',requestId:message.requestId,code,message:detail})
      }
      void handle(message).then(result=>reply(result.code,result.message),
        error=>reply(error.code ?? 'command_failed',error.message)).catch(()=>{})
    })
    connection.postMessage({km:'listen'})
  }
  const connect=()=>void refresh().catch(console.error)
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area==='local' && (changes.kmDisabledOrigins || changes.sharedLibrary))connect()
  })
  chrome.permissions.onAdded.addListener(connect)
  chrome.permissions.onRemoved.addListener(connect)
  chrome.runtime.onStartup.addListener(connect)
  chrome.runtime.onInstalled.addListener(connect)
  chrome.alarms.onAlarm.addListener(({name})=>{if(name===alarm)connect()})
  connect()
}
