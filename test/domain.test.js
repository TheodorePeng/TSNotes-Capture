import test from 'node:test'
import assert from 'node:assert/strict'
import { archiveMarkdown, captureEdit, timestamp, videoIdentity } from '../src/domain.js'

test('A/B/C Baidu paths have independent stable identities',()=>{
  const base='https://pan.baidu.com/pfile/video'
  const keys=['A','B','C'].map(name=>videoIdentity(base+'?path=%2F'+name+'.mp4',null,'same').key)
  assert.equal(new Set(keys).size,3)
  assert.equal(videoIdentity(base+'?from=recommend&path=%2FA.mp4',null,'different').key,keys[0])
  assert.equal(videoIdentity('https://pan.baidu.com/pfile/playlist?parent_path=%2Fa','',''),null)
})
test('Bilibili tracking does not define identity and parts are distinct',()=>{
  const base='https://www.bilibili.com/video/BV1cS4y1A7p2/'
  const key=url=>videoIdentity(url,'','B').key
  assert.equal(key(base),key(base+'?vd_source=demo&spm_id_from=123'))
  assert.notEqual(key(base+'?p=1'),key(base+'?p=2'))
})
test('generic sources with opaque identities are rejected',()=>{
  assert.equal(videoIdentity('https://example.com/page','blob:https://example.com/1','title'),null)
  assert.notEqual(videoIdentity('https://example.com/page','/one.mp4','title').key,videoIdentity('https://example.com/page','/two.mp4','title').key)
})
test('first screenshot creates a bullet and a caption cursor',()=>{
  const update=captureEdit('',null,'captureScreenshot',32500,'first.webp')
  assert.ok(update.text.startsWith('- '+timestamp(32500)))
  assert.ok(update.text.includes('    ![[first.webp]]'))
  assert.equal(update.text.slice(update.cursor-1,update.cursor+1),' \n')
})
test('screenshots append to the active bullet before a new nested bullet',()=>{
  const initial='- 总流程\n    - 技术原理\n        - 子项'
  const first=captureEdit(initial,initial.indexOf('技术原理')+4,'captureScreenshot',52014,'a.webp')
  const second=captureEdit(first.text,first.cursor,'captureScreenshot',63015,'b.webp')
  assert.ok(second.text.indexOf('a.webp')<second.text.indexOf('b.webp'))
  assert.ok(second.text.indexOf('b.webp')<second.text.indexOf('子项'))
  assert.ok(second.text.includes(timestamp(63015)))
})
test('new item follows the entire subtree',()=>{
  const text='- 第一项\n    - 子项\n- 第二项'
  const next=captureEdit(text,4,'newBulletWithTimestamp',1100)
  assert.equal(next.text,'- 第一项\n    - 子项\n- '+timestamp(1100)+' \n- 第二项')
})
test('archive yields TSNotes targets, preserving distinct body and caption time',()=>{
  const text=timestamp(1200)+'\n    '+timestamp(3022)
  const result=archiveMarkdown(text,'https://www.youtube.com/watch?v=abcdefg&t=8s')
  assert.match(result,/t=1s&type=TSNotes/)
  assert.match(result,/t=3s&type=TSNotes/)
  assert.doesNotMatch(result,/#capture-t=/)
})

test('a timestamp requested from a caption becomes a sibling bullet',()=>{
  const text='- Topic\n    <!-- live-image-figure:v1 -->\n    ![[ab.webp]]\n\n    '+timestamp(2000)+' Caption\n\n    <!-- /live-image-figure -->'
  const update=captureEdit(text,text.indexOf('Caption')+3,'insertTimestamp',6000)
  assert.equal(update.text,text+'\n- '+timestamp(6000)+' ')
})
