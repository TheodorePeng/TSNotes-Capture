import { build } from 'esbuild'
import { mkdir, copyFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const [mode, destination, ...extra] = process.argv.slice(2)
if ((mode && (mode !== '--outdir' || !destination)) || extra.length) {
  throw Error('Usage: node build.mjs [--outdir <output-directory>]')
}
const outdir = resolve(destination ?? 'dist')
await mkdir(outdir, {recursive:true})
await build({
  entryPoints:['src/worker.js','src/media.js','src/panel.js'],
  outdir,bundle:true,format:'iife',target:'chrome116',
  define:{TSNOTES_SHARED_LIBRARY:'true'}
})
await Promise.all(['manifest.json','panel.html','style.css']
  .map(file=>copyFile(file,join(outdir,file))))
