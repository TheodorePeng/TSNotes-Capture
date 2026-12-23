import { Text } from '@codemirror/state'
import { figureAt } from './figure.js'
import { parseTsnotesUrl, formatTsnotesMarkdown } from './tsnotes-url.ts'

export function videoIdentity(href, source, title) {
  const url = new URL(href)
  const parsed = parseTsnotesUrl(href)
  const supported = /^(youtube:|bilibili:|baidupan:path:)/.test(parsed.playbackIdentity ?? '')
  if (supported) return { key: parsed.playbackIdentity, url: parsed.cleanUrl, title }
  if (/(^|\.)(baidu\.com|bilibili\.com|youtube\.com)$/.test(url.hostname)) return null
  if (!source) return null
  const media = new URL(source, href)
  if (!/^https?:$/.test(media.protocol) || media.search || url.search) return null
  return {key: JSON.stringify([url.origin + url.pathname, media.origin + media.pathname]), url: url.origin + url.pathname, title}
}

export const timestamp = ms => {
  const total = Math.floor(ms / 1000)
  const minutes = String(Math.floor(total / 60) % 60).padStart(2,'0')
  const seconds = String(total % 60).padStart(2,'0')
  return `[${total >= 3600 ? Math.floor(total / 3600) + ':' : ''}${minutes}:${seconds}](#capture-t=${ms})`
}

export function archiveMarkdown(text, url) {
  return text.replace(/\[[\d:]+\]\(#capture-t=(\d+)\)/g, (_, ms) => formatTsnotesMarkdown(url, Number(ms)/1000).trim())
}

export function captureEdit(text, position, command, ms, image) {
  const tag = Number.isFinite(ms) ? timestamp(ms)+' ' : ''
  const rows = text.split('\n')
  const figure = position == null ? null : figureAt(Text.of(rows),Math.min(position,text.length))
  if(figure && command==='insertTimestamp')command='newBulletWithTimestamp'
  const at = figure ? figure.start - 1 : position == null ? rows.length - 1 : text.slice(0,position).split('\n').length - 1
  let bullet = at
  while (bullet >= 0 && !/^\s*- /.test(rows[bullet])) bullet--
  const hasBullet = bullet >= 0 && position != null
  const indent = hasBullet ? rows[bullet].match(/^\s*/)[0] : ''
  if (!image && command === 'insertTimestamp' && position != null) {
    return {text:text.slice(0,position)+tag+text.slice(position), cursor:position+tag.length}
  }
  let end = hasBullet ? bullet + 1 : rows.length
  while (hasBullet && end < rows.length && (!rows[end].trim() || (rows[end].match(/^\s*/)[0].length > indent.length && !/^\s*- /.test(rows[end])))) end++
  const newItem = !hasBullet || command.startsWith('newBullet')
  const offset = newItem && hasBullet ? (() => {
    let next = end
    while (next < rows.length && (!rows[next].trim() || rows[next].match(/^\s*/)[0].length > indent.length)) next++
    return next
  })() : end
  const body = indent + '    '
  const lines = newItem ? [indent+'- '+tag] : []
  if (image) lines.push(body+'<!-- live-image-figure:v1 -->',body+`![[${image}]]`,'',body+tag,'',body+'<!-- /live-image-figure -->')
  if (!text) rows.length = 0
  const cursorLine = Math.min(offset,rows.length) + (image ? lines.length-3 : 0)
  rows.splice(offset,0,...lines)
  return {text:rows.join('\n'),cursor:rows.slice(0,cursorLine).reduce((sum,line)=>sum+line.length+1,0)+rows[cursorLine].length}
}
