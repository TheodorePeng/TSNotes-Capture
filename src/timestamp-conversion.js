import { timestamp } from './domain.js'
import { parseClockToSeconds } from './time-format.ts'
import { comparePlaybackTargets, parseTsnotesUrl } from './tsnotes-url.ts'

const clock = String.raw`\d{1,4}[:：]\d{2}(?:[:：]\d{2})?`
const token = new RegExp(String.raw`(?<![\w:：/\\])(?:\[(${clock})\]|(${clock}))(?![\w:：/\\])`, 'g')
const protectedNodes = new Set([
  'FencedCode', 'CodeBlock', 'InlineCode', 'Image', 'Autolink', 'URL',
  'LinkReference', 'HTMLBlock', 'HTMLTag', 'Comment', 'CommentBlock'
])

export function timestampChanges(doc, tree, range, video, { rebind = false, plainOnly = false } = {}) {
  const changes = [], protectedLinks = []
  const excluded = []
  const add = (from, to, seconds, target = changes) => {
    if (from >= range.from && to <= range.to && seconds != null &&
        (!Number.isFinite(video?.duration) || seconds <= video.duration)) {
      target.push({from, to, insert: timestamp(seconds * 1000)})
    }
  }
  tree.iterate({from:range.from, to:range.to, enter(node) {
    const {name, from, to} = node
    if (name === 'Link') {
      const url = node.node.getChild('URL')
      const label = url && doc.sliceString(from + 1, to).match(new RegExp(String.raw`^(${clock})\]\(`))
      const body = doc.sliceString(from, to)
      // A standalone [12:35] is a timestamp in our notes, even if the parser sees a shortcut reference.
      if (!url && /^\[[\d:：]+\]$/.test(body)) return false
      excluded.push({from,to})
      if (!label || plainOnly) return false
      const href = doc.sliceString(url.from, url.to).replace(/^<|>$/g, '')
      if (/^#capture-t=\d+$/.test(href)) return false
      const seconds = parseClockToSeconds(label[1].replaceAll('：', ':'))
      const same = /^https?:\/\//i.test(href) && video?.url &&
        comparePlaybackTargets(video.url, href).level === 'same_playback' &&
        parseTsnotesUrl(href).timestampSeconds === seconds
      if (same) add(from,to,seconds)
      else add(from,to,seconds,protectedLinks)
      return false
    }
    if (protectedNodes.has(name)) {
      excluded.push({from,to})
      return false
    }
  }})
  let blocked = 0
  for (let n = doc.lineAt(range.from).number; n <= doc.lineAt(range.to).number; n++) {
    const line = doc.line(n)
    const literals = [...line.text.matchAll(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+|!?\[\[[^\]]*\]\]|\[[^\]]*\]\[[^\]]*\]/gi)]
    for (const match of line.text.matchAll(token)) {
      const from = line.from + match.index, to = from + match[0].length
      if (from < range.from || to > range.to) continue
      while (blocked < excluded.length && excluded[blocked].to <= from) blocked++
      if (excluded[blocked]?.from < to) continue
      if (literals.some(item => item.index < match.index + match[0].length && item.index + item[0].length > match.index)) continue
      const prefix = line.text.slice(0, match.index)
      const suffix = line.text.slice(match.index + match[0].length)
      if (/\\$|(?:下午|上午|凌晨|中午|晚上|比分|宽高比(?:例)?)\s*(?:为|是|[:：])?\s*$/u.test(prefix) || /^\s*(?:开会|集合|出发)/u.test(suffix)) continue
      add(from,to,parseClockToSeconds((match[1] ?? match[2]).replaceAll('：', ':')))
    }
  }
  if (rebind) changes.push(...protectedLinks)
  return {changes:changes.sort((a,b)=>a.from-b.from), protectedLinks}
}

export function preserveClipboardLinks(plain, html) {
  if (!html) return {text:plain, reliable:true}
  // Template contents are inert and are never attached to the document.
  const template = document.createElement('template')
  template.innerHTML = html
  const anchors = [...template.content.querySelectorAll('a')]
  if (!anchors.length) return {text:plain,reliable:true}
  const asLink = (anchor, label) => {
    const href = anchor.getAttribute('href') ?? ''
    if (!/^https?:\/\//i.test(href)) return null
    return `[${label.replace(/[\\[\]]/g, '\\$&')}](<${href.replace(/[<>\s]/g, char=>encodeURIComponent(char))}>)`
  }
  const fallback = () => {
    template.content.querySelectorAll('script,style').forEach(node=>node.remove())
    for (const anchor of anchors) {
      const label = anchor.textContent.trim().replace(/\s+/g,' ')
      const link = label && asLink(anchor,label)
      if (link) anchor.replaceWith(document.createTextNode(link))
    }
    for (const node of template.content.querySelectorAll('br,p,li,div,blockquote,pre,h1,h2,h3,h4,h5,h6')) {
      node.after(document.createTextNode('\n'))
    }
    return {text:template.content.textContent.trim() || plain,reliable:false}
  }
  const normalized = plain.replace(/\s+/g,' ')
  const spans = [...plain.matchAll(/\s+|[^\s]/g)]
  let cursor = 0
  const changes = []
  for (const anchor of anchors) {
    const label = anchor.textContent.trim().replace(/\s+/g,' ')
    if (!label) continue
    const start = normalized.indexOf(label,cursor)
    if (start < 0 || normalized.indexOf(label,start+label.length) >= 0) return fallback()
    cursor = start + label.length
    const from = spans[start].index
    const last = spans[cursor-1]
    const to = last.index + last[0].length
    if (plain[from-1]==='[' && plain.slice(to,to+2)==='](') continue
    const insert = asLink(anchor,plain.slice(from,to))
    if (!insert) return fallback()
    changes.push({from,to,insert})
  }
  let result = plain
  for (const {from,to,insert} of changes.reverse()) result = result.slice(0,from)+insert+result.slice(to)
  return {text:result,reliable:true}
}

export function trailingClock(text) {
  const match = text.match(new RegExp(String.raw`(?<![\w:：/\\])(?:\[${clock}\]|${clock})$`))
  return match?.[0]
}
