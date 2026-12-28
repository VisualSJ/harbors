import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, renameSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const dir = 'dist-release'
const list = join(dir, 'SHA256SUMS')
const name = 'harbor-bootstrap.tar.gz'
const line = (file) =>
  createHash('sha256')
    .update(readFileSync(join(dir, file)))
    .digest('hex') +
  '  ' +
  file
const records = existsSync(list) ? readFileSync(list, 'utf8').trim().split('\n') : []
if (process.argv.includes('--update')) {
  const next = records.filter((row) => !row.endsWith('  ' + name))
  next.push(line(name))
  writeFileSync(list + '.tmp', next.sort().join('\n') + '\n')
  renameSync(list + '.tmp', list)
  records.splice(0, records.length, ...next)
}
for (const file of new Set([name, ...readdirSync(dir).filter((f) => f.endsWith('.tar.gz'))])) {
  const rows = records.filter((row) => row.endsWith('  ' + file))
  if (rows.length !== 1 || rows[0] !== line(file)) throw Error('Missing or invalid digest: ' + file)
}

const trusted = process.env.HARBOR_BOOTSTRAP_SHA256
if (trusted !== undefined && line(name) !== trusted + '  ' + name) throw Error('Untrusted bootstrap digest')
