import { build } from 'esbuild'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const dir = 'dist-release/bootstrap'
mkdirSync(dir, { recursive: true })
const loader = (
  await build({
    entryPoints: ['frontend/protocol-client/internal/boot-loader.ts'],
    bundle: true,
    minify: true,
    target: 'es2022',
    write: false
  })
).outputFiles[0].text
const loaderHash = createHash('sha384').update(loader).digest('base64')
await build({
  define: { BOOT_LOADER: JSON.stringify(loader) },
  entryPoints: ['frontend/protocol-client/internal/boot.ts'],
  outfile: dir + '/boot.js',
  bundle: true,
  minify: true,
  target: 'es2022',
  format: 'esm'
})
const hash = createHash('sha384')
  .update(readFileSync(dir + '/boot.js'))
  .digest('base64')
writeFileSync(
  dir + '/index.html',
  `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';worker-src 'none';media-src blob:;script-src 'self' blob: 'sha384-${loaderHash}';style-src 'unsafe-inline';connect-src 'self';img-src data: blob:;font-src data:;frame-src 'self';object-src 'none';base-uri 'none';form-action 'none'">
<meta name="referrer"  content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="harbor-access" content="hub"><title>Harbors</title>
<style>body{margin:0;display:flex;flex-direction:column;height:100dvh;font:14px system-ui;color-scheme:light dark;background:Canvas;color:CanvasText}output{padding:6px;text-align:center}iframe{border:none;flex:1;width:100%}button{margin:auto;padding:12px}</style>
<script type="module" src="/boot.js" integrity="sha384-${hash}"></script></head>
<body><output>Harbors · 正在连接 / Connecting</output><button hidden>重新连接 / Retry</button></body></html>`
)
