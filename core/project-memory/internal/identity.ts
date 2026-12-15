import { execFile } from 'node:child_process'
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { directory, hash, read, write } from './files.js'

async function git(cwd: string, ...args: string[]) {
  return (await promisify(execFile)('git', args, { cwd, timeout: 2000, maxBuffer: 8192 })).stdout.trim()
}

// Reuse only Git discovery. Markdown and task state are always read live.
const identities = new Map<string, { stamp: string; identity: Identity }>()
function stamp(top: string, common: string) {
  const marker = join(top, '.git')
  const stat = statSync(marker, { bigint:true })
  const link = stat.isFile() ? read(marker) : ''
  return [stat.ino, link, hash(read(join(common, 'config')))].join('/')
}

export async function identify(path: string) {
  const cwd = realpathSync(path)
  let top = cwd
  while (!existsSync(join(top, '.git')) && dirname(top) !== top) top = dirname(top)
  if (!existsSync(join(top, '.git'))) return { root: cwd, common: cwd, remote: '' }
  const cached = identities.get(top)
  if (cached && cached.stamp === stamp(top, cached.identity.common)) return cached.identity
  const common = realpathSync(await git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
  const before = stamp(top, common)
  // Only keep a digest. Never persist remote URLs, credentials or signed query strings.
  const url = await git(cwd, 'config', '--local', '--get', 'remote.origin.url').catch(error => {
    if (error.code === 1) return ''
    throw error
  })
  const normalized = url.replace(/^[\w+.-]+:\/\//, '').replace(/^[^/]*@/, '')
    .split(/[?#]/)[0]!.replace(':', '/').replace(/\.git\/?$/, '')
  const identity = { root: top, common, remote: normalized ? hash(normalized) : '' }
  if (before !== stamp(top, common)) throw Error('Repository changed during lookup')
  identities.set(top, {stamp: before, identity})
  return identity
}

export interface Identity { root: string; common: string; remote: string }

export function locate(home: string, id: Identity, associate?: string) {
  const base = directory(join(home, 'projects'))
  const matches: string[] = []
  let selected = ''
  let alias = ''
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const path = join(base, entry.name, 'project.json')
    const text = read(path)
    if (!text) continue
    let stored
    try { stored = JSON.parse(text) } catch { continue }
    if (!stored || stored.remote !== id.remote) continue
    if (stored.aliases?.includes(id.common)) alias = entry.name
    else if (stored.common === id.common) selected = entry.name
    else if (id.remote) matches.push(entry.name)
  }
  if (alias) return { dir: join(base, alias), matches: [], root: id.root }
  if (associate) {
    if (!matches.includes(associate)) throw Error('Remote identity mismatch')
    if (selected) {
      const current = join(base, selected)
      if (read(join(current, 'MEMORY.md')) || readdirSync(directory(join(current, 'memory'))).length)
        throw Error('Existing memory must be kept separate')
    }
    const path = join(base, associate, 'project.json')
    const stored = JSON.parse(read(path))
    stored.aliases = [...(stored.aliases ?? []), id.common]
    write(path, JSON.stringify(stored, null, 2))
    selected = associate
  }
  if (!selected) {
    const name = basename(basename(id.common) === '.git' ? dirname(id.common) : id.common)
    const stem = name.replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 64) + '-' + hash(id.common).slice(0, 12)
    selected = existsSync(join(base, stem)) ? stem + '-' + hash(id.remote).slice(0, 12) : stem
    const dir = directory(join(base, selected))
    if (existsSync(join(dir, 'project.json'))) throw Error('Memory identity conflict')
    write(join(dir, 'project.json'), JSON.stringify({common: id.common, remote: id.remote}, null, 2))
  }
  const dir = join(base, selected)
  if (!existsSync(join(dir, 'MEMORY.md'))) write(join(dir, 'MEMORY.md'), '')
  return { dir, matches: associate ? [] : matches, root: id.root }
}
