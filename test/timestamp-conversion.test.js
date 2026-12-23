import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorState, Text } from '@codemirror/state'
import { markdown } from '@codemirror/lang-markdown'
import { history, undo, redo, isolateHistory } from '@codemirror/commands'
import { timestampChanges, trailingClock } from '../src/timestamp-conversion.js'

const parser = markdown().language.parser
const url = 'https://www.bilibili.com/video/BV1cS4y1A7p2/'
function scan(text, range = {from:0,to:text.length}, options, video = {url}) {
  return timestampChanges(Text.of(text.split('\n')), parser.parse(text), range, video, options)
}
const inserts = result => result.changes.map(item=>item.insert)

test('recognizes clock variants and respects known duration and ordinary times', () => {
  const text = '- [1:25]（12：35） 75:30 - 1:02:57\n- 下午 12:35 开会，比分为 10:12\n- 12:78'
  assert.deepEqual(inserts(scan(text)), [
    '[01:25](#capture-t=85000)', '[12:35](#capture-t=755000)',
    '[1:15:30](#capture-t=4530000)', '[1:02:57](#capture-t=3777000)'
  ])
  assert.equal(scan(text,undefined,undefined,{url,duration:100}).changes.length,1)
  assert.equal(trailingClock('继续写 1:02:35'),'1:02:35')
  assert.equal(trailingClock('继续写 1:02:'),undefined)
})

test('preserves different parts, unknown links and disagreements until explicitly rebound', () => {
  const text = [
    `[12:35](<${url}?t=755>)`,
    `[12:35](${url}?p=2&t=755)`,
    `[12:35](${url}?type=tsnotes&t=756)`,
    '[12:35](https://example.org/t=755)',
    '[12:35](#capture-t=755000)'
  ].join('\n')
  const result = scan(text)
  assert.equal(result.changes.length,1)
  assert.equal(result.protectedLinks.length,3)
  assert.equal(scan(text,undefined,{rebind:true}).changes.length,4)
  assert.equal(scan(text,{from:1,to:10}).changes.length,0)
})

test('protects code, literal URLs, images and existing timestamps while converting captions', () => {
  const text = [
    '- 说明',
    '    <!-- live-image-figure:v1 -->',
    '    ![[123.webp]]',
    '',
    '    [00:01](#capture-t=1000) 12:35',
    '    02:01 正文',
    '    <!-- /live-image-figure -->',
    '',
    '`01:23` ![12:34](file.png) https://example.org/12:35',
    '~~~',
    '1:02:35',
    '~~~'
  ].join('\n')
  const {changes} = scan(text)
  assert.deepEqual(changes.map(x=>x.insert),['[12:35](#capture-t=755000)','[02:01](#capture-t=121000)'])
  let state = EditorState.create({doc:text,extensions:[history()]})
  const editor = {
    get state(){return state},
    dispatch(tr){state=tr.state}
  }
  editor.dispatch(state.update({changes,annotations:isolateHistory.of('full')}))
  assert.equal(scan(state.doc.toString()).changes.length,0)
  const converted = state.doc.toString()
  assert.equal(undo(editor),true)
  assert.equal(state.doc.toString(),text)
  assert.equal(redo(editor),true)
  assert.equal(state.doc.toString(),converted)
})
