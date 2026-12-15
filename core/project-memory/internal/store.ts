import { existsSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { configHash, directory, hash, read, write } from './files.js'

export interface Library { dir: string; root: string; matches?: string[] }
export interface Fact {
  topic: string
  text: string
  source: string
  files: string[]
}
interface State {
  disabled?: boolean
  entries: Record<string, { digest: string; files: string[]; fingerprint: string; source: string }>
}

function metadata(lib: Library): State {
  const value = read(join(lib.dir, '.memory.json'))
  return value ? JSON.parse(value) : { entries: {} }
}

function pathFor(lib: Library, name: string) {
  if (name === 'MEMORY.md') return join(lib.dir, name)
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,90}\.md$/u.test(name)) throw Error('Invalid topic name')
  return join(directory(join(lib.dir, 'memory')), name)
}

export function inspect(lib: Library, name = 'MEMORY.md') {
  const state = metadata(lib)
  const files = readdirSync(directory(join(lib.dir, 'memory')), { withFileTypes: true })
    .filter(f => f.isFile() && f.name.endsWith('.md')).map(f => f.name).sort()
  const text = read(pathFor(lib, name))
  const record = state.entries[name]
  const managed = record && record.digest === hash(text)
  const stale = managed && record.fingerprint !== configHash(lib.root, record.files)
  return { path: lib.dir, matches: lib.matches ?? [], files: ['MEMORY.md', ...files], name, text,
    version: hash(text), enabled: !state.disabled, status: stale ? 'stale' : managed ? 'verified' : 'manual' }
}

// All mutations are synchronous within one daemon turn. Re-read the on-disk version at commit.
export function edit(lib: Library, name: string, version: string, text: string | null) {
  const path = pathFor(lib, name)
  if (hash(read(path)) !== version) throw Error('Memory changed on disk. Reload before saving.')
  if (text === null) {
    if (name === 'MEMORY.md') throw Error('Keep the memory index')
    unlinkSync(path)
  } else write(path, text)
}

export function enable(lib: Library, enabled: boolean) {
  write(join(lib.dir, '.memory.json'), JSON.stringify({ ...metadata(lib), disabled: !enabled }, null, 2))
}

export function remember(lib: Library, fact: Fact) {
  const state = metadata(lib)
  if (state.disabled) return
  const name = fact.topic + '-' + hash(fact.text).slice(0, 10) + '.md'
  const path = pathFor(lib, name)
  const old = state.entries[name]
  const before = read(path)
  if (old ? old.source === fact.source || old.digest !== hash(before) : existsSync(path)) return
  const fingerprint = configHash(lib.root, fact.files)
  if (old?.fingerprint === fingerprint) return
  const text = '# ' + fact.topic + '\n\n' + fact.text + '\n\n来源 ' + fact.source +
    ' · ' + new Date().toISOString().slice(0, 10) + '\n'
  state.entries[name] = { digest: hash(text), files: fact.files, fingerprint, source: fact.source }
  if (read(path) !== before) return
  write(path, text)
  write(join(lib.dir, '.memory.json'), JSON.stringify(state, null, 2))
}

export function recall(lib: Library, query: string) {
  const index = inspect(lib)
  const terms = [...new Set(query.toLowerCase().match(/[a-z0-9_-]{3,}|[\p{Script=Han}]{2,}/gu))]
  const notes = index.files.slice(1, 101).flatMap(name => {
    const text = read(pathFor(lib, name))
    const haystack = (name + ' ' + text.slice(0, 500)).toLowerCase()
    const score = name.startsWith('correction-') ? 1 : terms.filter(t => haystack.includes(t)).length
    return score ? [{ name, score }] : []
  }).sort((a,b) => b.score - a.score)
  const selected = notes.slice(0, 5).map(({ name }) => {
    const note = inspect(lib, name)
    return note.status === 'stale' ? name + ' (configuration changed; revalidate)' : note.text
  }).join('\n').slice(0, 4000)
  return [index.text.slice(0, 2000), selected].filter(Boolean).join('\n')
}
