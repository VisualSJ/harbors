import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
const dir = 'frontend/dist/workbench'
await build({
  entryPoints: ['frontend/main.tsx'],
  outfile: dir + '/app.js',
  minify: true,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  jsx: 'automatic',
  legalComments: 'none',
  define: {
    WORKBENCH_MARK: JSON.stringify('data:image/svg+xml;base64,' + readFileSync('frontend/public/favicon.svg').toString('base64')),
    'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' },
  loader: { '.svg': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl' }
})
const files = ['app.js', 'app.css'].map((name) => {
  const data = readFileSync(dir + '/' + name)
  if (!data.length || data.length > 8 * 1024 * 1024) throw Error('Workbench size')
  return { name, size: data.length, digest: createHash('sha256').update(data).digest('hex') }
})
const version = JSON.parse(readFileSync('frontend/package.json')).version
writeFileSync(dir + '/manifest.json', JSON.stringify({ version, files }))
