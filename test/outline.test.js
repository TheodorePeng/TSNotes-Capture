import test from 'node:test'
import assert from 'node:assert/strict'
import { Text } from '@codemirror/state'
import { outline } from '../src/outline.js'

test('nested captures and literal caption bullets share their owner indentation',()=>{
  const rows=outline(Text.of(['- root','    - child','        <!-- live-image-figure:v1 -->',
    '        ![[ab.webp]]','','        - literal caption','','        <!-- /live-image-figure -->',
    '    - sibling','- next']))
  assert.equal(rows[2].depth,1)
  assert.equal(rows[4].guides,2)
  assert.equal(rows[4].owner,rows[2])
  assert.equal(rows[6].bullet,false)
  assert.equal(rows[6].kind,'caption')
  assert.equal(rows[9].guides,1)
  assert.equal(rows[10].guides,0)
})
