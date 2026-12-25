import assert from 'node:assert/strict'
import test from 'node:test'
import { sourceIssues } from '../src/source-mode.js'

const image = 'ab12.webp'
const figure = [
  '  <!-- live-image-figure:v1 -->',
  '  ![[ab12.webp]]',
  '',
  '  [24:53](#capture-t=1493000) 图注',
  '',
  '  <!-- /live-image-figure -->'
].join('\n')

test('source diagnostics preserve valid and intentionally removed figures', () => {
  const known = new Set([image])
  assert.deepEqual(sourceIssues('- 说明\n' + figure, known), [])
  assert.deepEqual(sourceIssues('- 说明', known), [])
  assert.equal(sourceIssues(figure, new Set())[0].label, '找不到图片附件')
  const broken = figure.replace('<!-- /live-image-figure -->', '')
  assert.equal(sourceIssues(broken, known)[0].line, 1)
  assert.equal(sourceIssues(figure.replace('1493000','wrong'), known)[0].line, 4)
})
