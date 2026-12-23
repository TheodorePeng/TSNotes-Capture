import { zipSync,strToU8 } from 'fflate'
import { archiveMarkdown } from './domain.js'

export async function makeExport(stored,images,formal=false) {
  const files={}
  const captures=[]
  const referenced=new Set([...stored.text.matchAll(/!\[\[([a-f\d-]+\.webp)\]\]/g)].map(match=>match[1]))
  for(const image of images){
    if(!referenced.delete(image.id))continue
    const file='attachments/'+image.id
    files[file]=new Uint8Array(await image.blob.arrayBuffer())
    captures.push({file,ms:image.ms})
  }
  if(referenced.size)throw Error('草稿包含丢失的截图，导出未完成。')
  const source=new URL(stored.url)
  if(!['http:','https:'].includes(source.protocol))throw Error('来源链接不受支持。')
  source.username=''
  source.password=''
  source.hash=''
  const allowed=new Set(['v','p','page','cid','path'])
  for(const name of [...source.searchParams.keys()])if(!allowed.has(name))source.searchParams.delete(name)
  const timestamps=[...stored.text.matchAll(/\[[\d:]+\]\(#capture-t=(\d+)\)/g)].map(match=>Number(match[1]))
  const body=(formal?archiveMarkdown(stored.text,source.href):stored.text)
    .replace(/!\[\[([a-f\d-]+\.webp)\]\]/g,(_,file)=>formal?'![[attachments/'+file+']]':'![](attachments/'+file+')')
    .replace(/\[([\d:]+)\]\(#capture-t=(\d+)\)/g,(_,label,ms)=>`${label} (${Number(ms)/1000}s)`)
  files['note.md']=strToU8(`来源 ${source.href}\n\n${body}\n`)
  files['metadata.json']=strToU8(JSON.stringify({schemaVersion:1,title:stored.title,sourceUrl:source.href,timestamps,captures},null,2))
  return zipSync(files)
}
