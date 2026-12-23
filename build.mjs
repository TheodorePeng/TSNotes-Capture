import { build } from 'esbuild'
import { mkdir, copyFile } from 'node:fs/promises'
await mkdir('dist', {recursive:true})
await build({entryPoints:['src/worker.js','src/media.js','src/panel.js'],outdir:'dist',bundle:true,format:'iife',target:'chrome116'})
await Promise.all(['manifest.json','panel.html','style.css'].map(file=>copyFile(file,'dist/'+file)))
