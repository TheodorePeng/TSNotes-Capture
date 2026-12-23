import test from 'node:test'
import assert from 'node:assert/strict'
import { unzipSync,strFromU8 } from 'fflate'
import { Text } from '@codemirror/state'
import { makeExport } from '../src/export.js'
import { captureEdit } from '../src/domain.js'
import { figureAt } from '../src/figure.js'

const id='abc-123.webp'
const text=captureEdit('',null,'captureScreenshot',52155,id).text
const draft={title:'视频',url:'https://www.bilibili.com/video/BV1cS4y1A7p2/?p=2&token=secret',text}
const image={id,ms:52155,blob:new Blob(['frame'],{type:'image/webp'})}

test('export bundles only referenced attachments and keeps time and source metadata',async()=>{
  const entries=unzipSync(await makeExport(draft,[image,{...image,id:'unused.webp'}]))
  assert.deepEqual(Object.keys(entries).sort(),['attachments/'+id,'metadata.json','note.md'])
  assert.equal(strFromU8(entries['attachments/'+id]),'frame')
  assert.match(strFromU8(entries['note.md']),/!\[\]\(attachments\/abc-123.webp\)/)
  const meta=JSON.parse(strFromU8(entries['metadata.json']))
  assert.deepEqual(meta.timestamps,[52155,52155])
  assert.match(meta.sourceUrl,/\?p=2$/)
  assert.doesNotMatch(strFromU8(entries['note.md']),/secret/)
})
test('missing attachment prevents an incomplete ZIP',async()=>{
  await assert.rejects(makeExport(draft,[]),/丢失的截图/)
})
test('figure selection includes caption and guards neighboring paragraphs',()=>{
  const doc=Text.of((text+'\n- 下一项').split('\n'))
  const figure=figureAt(doc,doc.line(3).from)
  assert.match(doc.sliceString(figure.from,figure.to),/52\.?.*|capture-t=52155/)
  assert.equal(doc.sliceString(figure.after),'- 下一项')
  assert.equal(figureAt(doc,doc.length),null)
})
