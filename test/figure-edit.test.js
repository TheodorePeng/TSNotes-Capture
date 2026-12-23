import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorState, Text } from '@codemirror/state'
import { history, undo } from '@codemirror/commands'
import { figureAt, remainingFigureParts } from '../src/figure.js'
import { outline } from '../src/outline.js'

const block=['    <!-- live-image-figure:v1 -->','    ![[ab.webp]]','','    [00:05](#capture-t=5000) Caption','','    <!-- /live-image-figure -->']
const doc=Text.of(['- Before',...block,...block,'- After'])

test('deleting only an image removes the corresponding complete figure in one undo step',()=>{
  const filter=EditorState.transactionFilter.of(tr=>{
    if (!tr.isUserEvent('delete')) return tr
    return [tr,{changes:remainingFigureParts(tr.startState.doc,tr.changes),sequential:true}]
  })
  let state=EditorState.create({doc,extensions:[history(),filter]})
  const picture=doc.line(3)
  state=state.update({changes:{from:picture.from+4,to:picture.to},userEvent:'delete.forward'}).state
  assert.deepEqual(state.doc.toJSON(),['- Before',...block,'- After'])
  assert.ok(undo({state,dispatch:tr=>{state=tr.state}}))
  assert.ok(state.doc.eq(doc))
})

test('caption text edits preserve the image and delimiters',()=>{
  const row=doc.line(5)
  const changes=EditorState.create({doc}).changes({from:row.to-7,to:row.to})
  assert.deepEqual(remainingFigureParts(doc,changes),[])
  assert.ok(figureAt(changes.apply(doc),row.from))
})

test('legacy empty wrappers are hidden without hiding notes or neighboring figures',()=>{
  const source=Text.of(['- Previous','    <!-- live-image-figure:v1 -->','','    <!-- /live-image-figure -->','- Next',...block])
  const rows=outline(source)
  assert.deepEqual(rows.slice(2,5).map(row=>row.kind),['marker','marker','marker'])
  assert.equal(rows[1].children,false)
  assert.ok(rows[5].bullet)
  assert.equal(rows[7].kind,'picture')
  const orphanText=outline(Text.of(['- Entry','    <!-- live-image-figure:v1 -->','    Keep this caption','    <!-- /live-image-figure -->']))
  assert.equal(orphanText[2].kind,'marker')
  assert.notEqual(orphanText[3].kind,'marker')
})

test('caption timestamps use the first line and preserve continuation text and undo',async()=>{
  const {captionAt,captionTimestampChange}=await import('../src/figure.js')
  for(const existing of ['', '[00:05](#capture-t=5000) ']){
    const source=Text.of(['- Before',...block.slice(0,3),'    '+existing+'Caption','    More',...block.slice(-1)])
    const position=source.line(6).to
    let state=EditorState.create({doc:source,selection:{anchor:position},extensions:[history()]})
    const caption=captionAt(source,position)
    assert.equal(captionAt(source,source.line(4).to),null)
    const changes=captionTimestampChange(source,caption,'[00:09](#capture-t=9000)')
    state=state.update({changes,userEvent:'input.capture'}).state
    assert.equal(state.doc.line(5).text,'    [00:09](#capture-t=9000) Caption')
    assert.equal(state.selection.main.head,state.doc.line(6).to)
    assert.ok(undo({state,dispatch:tr=>{state=tr.state}}))
    assert.ok(state.doc.eq(source))
  }
})

test('deleting the newline after a figure never removes its image or caption',async()=>{
  const {blankAfterFigure}=await import('../src/figure.js')
  const source=Text.of(['- Parent',...block,'','','- Next'])
  const blank=source.line(8)
  const state=EditorState.create({doc:source})
  const boundary=state.changes({from:blank.from-1,to:blank.from})
  assert.deepEqual(remainingFigureParts(source,boundary),[])
  const after=state.changes(blankAfterFigure(source,blank.from)).apply(source)
  assert.deepEqual(after.toJSON(),['- Parent',...block,'','- Next'])
  const last=Text.of(['- Parent',...block,''])
  const trimmed=EditorState.create({doc:last}).changes(blankAfterFigure(last,last.length)).apply(last)
  assert.deepEqual(trimmed.toJSON(),['- Parent',...block])
})
