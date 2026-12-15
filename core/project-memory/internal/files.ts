import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const hash = (text: string) => createHash('sha256').update(text).digest('hex')

export function directory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (!lstatSync(path).isDirectory()) throw Error('Invalid memory directory')
  return path
}

export function read(path: string) {
  if (!existsSync(path)) return ''
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size > 128 * 1024) throw Error('Expected a regular file up to 128 KiB')
  return readFileSync(path, 'utf8')
}

export function write(path: string, text: string) {
  if (Buffer.byteLength(text) > 128 * 1024) throw Error('Memory exceeds 128 KiB')
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' })
  renameSync(tmp, path)
}

export function configHash(root: string, files: string[]) {
  return hash(JSON.stringify(files.map(name => {
    if (!/^[.\w/-]+$/.test(name) || name.includes('..')) throw Error('Invalid configuration path')
    const path = join(root, name)
    if (!existsSync(path)) return null
    if (!realpathSync(path).startsWith(realpathSync(root) + '/')) throw Error('External configuration')
    return read(path)
  })))
}
