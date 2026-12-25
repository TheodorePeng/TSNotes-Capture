import { Text } from '@codemirror/state'
import { figureAt } from './figure.js'
import { bulletFor, indentation, subtreeEnd } from './outline.js'
import { parseTsnotesUrl, formatTsnotesMarkdown } from './tsnotes-url.ts'

const baiduVideoKey = 'baidupan:path:'

function baiduVideoTitle(url, key, title) {
  const isVideoPage = ['pan.baidu.com','yun.baidu.com'].includes(url.hostname) &&
    url.pathname === '/pfile/video'
  const path = isVideoPage ? url.searchParams.get('path')?.trim() : null
  const storedPath = key?.startsWith(baiduVideoKey) ? key.slice(baiduVideoKey.length) : ''
  if (!isVideoPage && !storedPath) return title
  const filename = (path || storedPath).split('/').at(-1).trim()
  if (filename) return filename
  const storedTitle = title?.trim()
  return storedTitle && !/^(?:plan\.md|百度网盘(?:\s*-\s*视频播放)?)$/i.test(storedTitle)
    ? title : '百度网盘视频'
}

export function draftTitle(draft) {
  return baiduVideoTitle(new URL(draft.url), draft.key, draft.title)
}

export function videoIdentity(href, source, title) {
  const url = new URL(href)
  const parsed = parseTsnotesUrl(href)
  const supported = /^(youtube:|bilibili:|baidupan:path:)/.test(parsed.playbackIdentity ?? '')
  if (supported) {
    const key = parsed.playbackIdentity
    return { key, url: parsed.cleanUrl, title: baiduVideoTitle(url, key, title) }
  }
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
  const doc=Text.of(rows)
  const cursor=position==null ? null : Math.min(position,text.length)
  const figure=cursor==null ? null : figureAt(doc,cursor)
  if(figure && command==='insertTimestamp')command='newBulletWithTimestamp'
  const bullet=cursor==null ? null : bulletFor(doc,figure ? figure.start-1 : doc.lineAt(cursor).number)
  const indent=bullet ? bullet.text.slice(0,indentation(bullet)) : ''
  if(!image && command==='insertTimestamp' && position!=null){
    return {text:text.slice(0,position)+tag+text.slice(position), cursor:position+tag.length}
  }
  const newItem=!bullet || command.startsWith('newBullet')
  let offset=rows.length
  if(bullet){
    if(newItem)offset=subtreeEnd(doc,bullet,figure).number
    else if(figure)offset=figure.end
    else{
      // Insert a capture in the item body before its nested list items.
      offset=bullet.number
      while(offset<rows.length && (!rows[offset].trim() ||
        (indentation(doc.line(offset+1))>indent.length && !/^\s*- /.test(rows[offset]))))offset++
    }
  }
  const body = indent + '    '
  const lines = newItem ? [indent+'- '+tag] : []
  if (image) lines.push(body+'<!-- live-image-figure:v1 -->',body+`![[${image}]]`,'',body+tag,'',body+'<!-- /live-image-figure -->')
  if (!text) rows.length = 0
  const cursorLine = Math.min(offset,rows.length) + (image ? lines.length-3 : 0)
  rows.splice(offset,0,...lines)
  return {text:rows.join('\n'),cursor:rows.slice(0,cursorLine).reduce((sum,line)=>sum+line.length+1,0)+rows[cursorLine].length}
}
