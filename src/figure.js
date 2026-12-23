const opening=/^\s*<!-- live-image-figure:v1(?:\s.+)? -->\s*$/
const closing=/^\s*<!-- \/live-image-figure -->\s*$/
const image=/^\s*!\[\[([a-f\d-]+\.webp)\]\]\s*$/

export function figureAt(doc,position) {
  const line=doc.lineAt(position)
  let start=line.number
  while(start>0&&!opening.test(doc.line(start).text)){
    if(start!==line.number&&closing.test(doc.line(start).text))return null
    start--
  }
  if(!start||start===doc.lines)return null
  const picture=doc.line(start+1)
  if(!image.test(picture.text))return null
  for(let end=start+2;end<=doc.lines;end++){
    const row=doc.line(end)
    if(opening.test(row.text))return null
    if(closing.test(row.text)){
      if(line.number>end)return null
      const first=doc.line(start)
      return {from:first.from,to:row.to,after:row.to<doc.length?row.to+1:row.to,start,end,picture}
    }
  }
  return null
}

export const isFigureMarker = text => opening.test(text) || closing.test(text)

// Return the structural pieces of a figure that survive a native edit which
// removed part of its image or delimiters. Map them through the original edit.
export function remainingFigureParts(doc, changes) {
  const edited = []
  const figures = new Map()
  changes.iterChangedRanges((from, to) => {
    edited.push({from,to})
    for (let n=doc.lineAt(from).number; n<=doc.lineAt(to).number; n++) {
      const row=doc.line(n)
      if (!image.test(row.text) && !isFigureMarker(row.text)) continue
      const figure=figureAt(doc,row.from)
      if (figure && from<row.to && to>row.from) figures.set(figure.from,figure)
    }
  })
  const result = []
  const remove = (from,to) => {
    if (from>=to) return
    const mappedFrom=changes.mapPos(from,1)
    const mappedTo=changes.mapPos(to,-1)
    if (mappedFrom<mappedTo) result.push({from:mappedFrom,to:mappedTo})
  }
  for (const figure of figures.values()) {
    let cursor=figure.from
    for (const {from,to} of edited) {
      if (to<=cursor) continue
      if (from>=figure.after) break
      remove(cursor,from)
      cursor=Math.max(cursor,to)
    }
    remove(cursor,figure.after)
  }
  return result.sort((a,b)=>a.from-b.from)
}

// The first caption line follows the blank separator after the image.
export function captionAt(doc,position) {
  const figure=figureAt(doc,position)
  if(!figure)return null
  const first=figure.picture.number+2
  const line=doc.lineAt(position)
  return line.number>=first && line.number<figure.end ? {first,line,figure} : null
}

export function captionTimestampChange(doc,caption,tag) {
  const line=doc.line(caption.first)
  const indent=doc.line(caption.figure.picture.number).text.match(/^ */)[0]
  const prefix=line.text.match(/^ */)[0]
  const previous=line.text.slice(prefix.length).match(/^\[[\d:]+\]\(#capture-t=\d+\) ?/)
  if(!line.text.trim())return {from:line.from,to:line.to,insert:indent+tag+' '}
  const from=line.from+prefix.length
  return {from,to:from+(previous?.[0].length ?? 0),insert:tag+' '}
}


// Delete the blank line itself so the newline after a hidden delimiter
// remains in place when another bullet follows.
export function blankAfterFigure(doc,position) {
  const line=doc.lineAt(position)
  if(line.number===1 || line.text.trim())return null
  const previous=doc.line(line.number-1)
  if(!closing.test(previous.text)||!figureAt(doc,previous.from))return null
  return line.number<doc.lines
    ? {from:line.from,to:line.to+1}
    : {from:previous.to,to:line.to}
}
