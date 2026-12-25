import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import vm from 'node:vm'

const bundle=(await build({entryPoints:['src/media.js'],bundle:true,write:false,format:'iife'})).outputFiles[0].text

function fixture(){
  const video={
    videoWidth:1920, videoHeight:1080, readyState:4, paused:false,
    currentSrc:'blob:https://pan.baidu.com/one',currentTime:52.25,
    getClientRects:()=>[{}],
    pause(){this.paused=true},
    async play(){this.paused=false}
  }
  const players=[video]
  let receive
  let actualDrawTime
  const location={hostname:'pan.baidu.com',href:'https://pan.baidu.com/pfile/video?path=%2FA.mp4'}
  const sandbox={
    URL,location,setTimeout,clearTimeout,window:{addEventListener(){}},
    document:{
      title:'A',
      querySelectorAll:()=>players,
      createElement(){
        return {
          getContext:()=>({drawImage(media){actualDrawTime=media.currentTime}}),
          toDataURL:()=> 'data:image/webp;base64,AA=='
        }
      }
    },
    chrome:{runtime:{id:'fixture',onMessage:{addListener(handler){receive=handler}}}}
  }
  vm.runInNewContext(bundle,sandbox)
  const send=parameters=>new Promise(resolve=>receive({type:'media',...parameters},{id:'fixture'},resolve))
  return {video,players,location,send,drawTime:()=>actualDrawTime}
}

test('bundled content script samples and captures the same frame context',async()=>{
  const {send,video,drawTime}=fixture()
  const reply=await send({action:'captureScreenshot',key:'baidupan:path:/A.mp4',pause:true})
  assert.equal(reply.data.ms,52250)
  assert.equal(reply.data.image,'data:image/webp;base64,AA==')
  assert.equal(drawTime(),52.25)
  assert.equal(video.paused,true)
})
test('Baidu SPA rejects an A frame during the switch to B',async()=>{
  const {send,video,location}=fixture()
  await send({action:'probe'})
  location.href='https://pan.baidu.com/pfile/video?path=%2FB.mp4'
  assert.match((await send({action:'captureScreenshot'})).error,/正在切换/)
  video.currentSrc='blob:https://pan.baidu.com/two'
  assert.equal((await send({action:'probe'})).data.identity.key,'baidupan:path:/B.mp4')
  assert.match((await send({action:'seek',key:'baidupan:path:/A.mp4',ms:1000})).error,/已切换/)
})

test('seek reports actual placement and handles a rejected play request',async()=>{
  const {send,video}=fixture()
  video.paused=true
  video.play=async()=>{throw Error('autoplay denied')}
  const reply=await send({action:'seek',key:'baidupan:path:/A.mp4',ms:12000})
  assert.equal(reply.data.ms,12000)
  assert.equal(reply.data.playing,false)
  Object.defineProperty(video,'currentTime',{get:()=>0,set:()=>{}})
  assert.equal((await send({action:'seek',key:'baidupan:path:/A.mp4',ms:12000})).code,'seek_unavailable')
})

test('Bilibili controls the clear main video when the preview is also visible',async()=>{
  const {send,video,players,location}=fixture()
  location.hostname='www.bilibili.com'
  location.href='https://www.bilibili.com/video/BV1cS4y1A7p2/'
  video.getBoundingClientRect=()=>({width:668,height:376})
  video.paused=true
  const preview={...video,paused:false,getBoundingClientRect:()=>({width:142,height:80})}
  players.push(preview)
  const result=await send({action:'seek',ms:10000})
  assert.equal(result.data.ms,10000)
  assert.equal(video.currentTime,10)
  assert.equal(preview.currentTime,52.25)
})

test('Baidu ignores tracking changes and can return to the previous file before a switch completes',async()=>{
  const {send,location}=fixture()
  await send({action:'probe'})
  location.href='https://pan.baidu.com/pfile/video?path=%2FB.mp4'
  assert.equal((await send({action:'probe'})).code,'target_changed')
  location.href='https://pan.baidu.com/pfile/video?path=%2FA.mp4&from=tracking'
  const {data}=await send({action:'probe',identityOnly:true})
  assert.equal(data.identity.key,'baidupan:path:/A.mp4')
  assert.equal('ms' in data,false)
})
