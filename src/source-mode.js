import { Text } from '@codemirror/state'
import { figureAt } from './figure.js'

export function sourceIssues(markdown, attachmentIds) {
  const doc = Text.of(markdown.split('\n'))
  const issues = []
  function add(line, label, token) {
    issues.push({line, label, signature: label + '|' + token})
  }
  let figureEnd = 0
  for (let number = 1; number <= doc.lines; number++) {
    const line = doc.line(number)
    const value = line.text.trim()
    if (/^<!--\s*\/?live-image-figure\b/.test(value) && number > figureEnd) {
      const figure = figureAt(doc, line.from)
      if (figure?.start === number) figureEnd = figure.end
      else add(number, '图片块标记不完整', value)
    }
    for (const [, id] of value.matchAll(/!\[\[([a-f\d-]+\.webp)\]\]/g)) {
      if (!attachmentIds.has(id)) add(number, '找不到图片附件', id)
      if (number > figureEnd) add(number, '图片引用位于图片块之外', id)
    }
    if (value.replace(/\[[\d:]+\]\(#capture-t=\d+\)/g, '').includes('#capture-t=')) {
      add(number, '时间戳链接格式异常', value)
    }
  }
  return issues
}
