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
  readFileSync('frontend/protocol-client/internal/boot.html', 'utf8')
    .replace('{{loaderHash}}', loaderHash)
    .replace('{{hash}}', hash)
)
