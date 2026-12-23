import { figureAt,isFigureMarker } from './figure.js'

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
