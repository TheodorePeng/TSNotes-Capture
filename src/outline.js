import { figureAt,isFigureMarker } from './figure.js'

export const indentation = line => line.text.match(/^\s*/)[0].length

export function bulletFor(doc,number) {
  for(let n=number;n>0;n--){
    const line=doc.line(n)
    if(isFigureMarker(line.text)){
      const figure=figureAt(doc,line.from)
      if(figure){
        n=figure.start
        continue
      }
    }
    if(/^\s*- /.test(line.text))return line
  }
  return null
}

// An active image is part of the item even in drafts with legacy indentation.
export function subtreeEnd(doc,bullet,activeFigure) {
  const indent=indentation(bullet)
  let last=activeFigure ? doc.line(activeFigure.end) : bullet
  for(let n=last.number+1;n<=doc.lines;n++){
    const line=doc.line(n)
    if(/^\s*<!-- live-image-figure:v1/.test(line.text)){
      const figure=figureAt(doc,line.from)
      if(figure){
        n=figure.end
        last=doc.line(n)
        continue
      }
    }
    if(line.text.trim() && indentation(line)<=indent)break
    if(line.text.trim())last=line
  }
  return last
}

export function outline(doc) {
  const rows = []
  const stack = []
  let figure
  let emptyFigureEnd=0
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    const prefix = line.text.match(/^(\s*)(- )?/)
    const indent = prefix[1].length
    const bullet = !!prefix[2]
    if (figure && n > figure.end) figure = undefined
    if (!figure && /^\s*<!-- live-image-figure:v1/.test(line.text)) {
      figure=figureAt(doc,line.from)
      if (!figure) {
        let end=n+1
        while (end<=doc.lines && !doc.line(end).text.trim()) end++
        if (end<=doc.lines && /^\s*<!-- \/live-image-figure -->\s*$/.test(doc.line(end).text)) emptyFigureEnd=end
      }
    }
    const hiddenMarker=isFigureMarker(line.text) || n<=emptyFigureEnd
    if (!figure && !hiddenMarker && line.text.trim()) {
      while (stack.length && stack.at(-1).indent >= indent) stack.pop()
    }
    const owner = stack.at(-1)
    const depth = bullet && !figure ? stack.length : owner?.depth ?? 0
    const guides = stack.length
    const kind = hiddenMarker ? 'marker' : figure && (n === figure.picture.number ? 'picture' : 'caption')
    const row = {depth,guides,bullet:bullet && !figure,indent,kind,owner,children:false,figure}
    rows[n] = row
    if (owner && line.text.trim() && (!hiddenMarker || figure)) owner.children = true
    if (row.bullet) stack.push(row)
  }
  return rows
}
