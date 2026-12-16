import { existsSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { sensitive, type Fact } from './evidence.js'
import { configHash, directory, hash, read, write } from './files.js'

export interface Library { dir: string; root: string; matches?: string[] }
interface State {
  disabled?: boolean
  locks?: Record<string, boolean>
  removed?: string[]
  entries: Record<string, { digest: string; files: string[]; fingerprint: string; source: string; agent?: boolean; failed?: boolean; successes?: number }>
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
  const stale = managed && (record.failed || record.fingerprint !== configHash(lib.root, record.files))
  const historyDir = join(lib.dir, '.history', name)
  const history = existsSync(historyDir) ? readdirSync(directory(historyDir)).filter(file => file.endsWith('.md')).sort().reverse() : []
  const locked = state.locks?.[name] ?? (!managed && files.includes(name) || name.startsWith('correction-'))
  return { path: lib.dir, matches: lib.matches ?? [], files: ['MEMORY.md', ...files], name, text,
    history, locked, removed: state.removed ?? [], source: managed ? record.source : undefined,
    version: hash(text), enabled: !state.disabled, status: stale ? 'stale' : managed ? record.agent ? 'agent' : 'verified' : 'manual' }
}

function persist(lib: Library, state: State) {
  write(join(lib.dir, '.memory.json'), JSON.stringify(state, null, 2))
}

function snapshot(lib: Library, name: string, text: string, source: string) {
  const dir = directory(join(directory(join(lib.dir, '.history')), name))
  const revision = new Date().toISOString() + '-' + hash(text).slice(0, 10) + '.md'
  write(join(dir, revision), text)
  write(join(dir, revision + '.source'), source)
}

// All mutations are synchronous within one daemon turn. Re-read the on-disk version at commit.
export function edit(lib: Library, name: string, version: string, text: string | null) {
  const path = pathFor(lib, name)
  if (hash(read(path)) !== version) throw Error('Memory changed on disk. Reload before saving.')
  const state = metadata(lib)
  if (existsSync(path)) snapshot(lib, name, read(path), state.entries[name]?.source ?? 'user')
  if (text === null) {
    if (name === 'MEMORY.md') throw Error('Keep the memory index')
    unlinkSync(path)
    state.removed = [...new Set([...(state.removed ?? []), name])]
  } else {
    write(path, text)
    state.removed = state.removed?.filter(n => n !== name)
  }
  state.locks = {...state.locks, [name]: true}
  delete state.entries[name]
  persist(lib, state)
}

export function enable(lib: Library, enabled: boolean) {
  write(join(lib.dir, '.memory.json'), JSON.stringify({ ...metadata(lib), disabled: !enabled }, null, 2))
}

export function remember(lib: Library, fact: Fact) {
  const state = metadata(lib)
  if (state.disabled) return
  const name = fact.topic + '-' + hash(fact.text).slice(0, 10) + '.md'
  const path = pathFor(lib, name)
  if (state.locks?.[name] || state.removed?.includes(name)) return
  const old = state.entries[name]
  const before = read(path)
  if (old?.agent) return
  if (old ? old.source === fact.source || old.digest !== hash(before) : existsSync(path)) return
  const fingerprint = configHash(lib.root, fact.files)
  if (old?.fingerprint === fingerprint && !old.failed) return
  const text = '# ' + fact.topic + '\n\n' + fact.text + '\n\n来源 ' + fact.source +
    ' · ' + new Date().toISOString().slice(0, 10) + '\n'
  state.entries[name] = { digest: hash(text), files: fact.files, fingerprint, source: fact.source }
  if (read(path) !== before) return
  if (old) snapshot(lib, name, before, old.source)
  write(path, text)
  persist(lib, state)
}

export function search(lib: Library, query: string, automatic = false) {
  const index = inspect(lib)
  const needle = query.trim().toLowerCase().slice(0, 1000)
  const terms = [...new Set(needle.match(/[a-z0-9_-]{3,}|[\p{Script=Han}]{2,}/gu))]
  const notes = index.files.slice(1).flatMap(name => {
    const text = read(pathFor(lib, name))
    const haystack = (name + ' ' + (automatic ? text.slice(0, 500) : text)).toLowerCase()
    const score = name.toLowerCase() === needle ? 1000
      : automatic && name.startsWith('correction-') ? 100
      : haystack.includes(needle) ? 1 + terms.length : terms.filter(t => haystack.includes(t)).length
    return score ? [{ name, score }] : []
  }).sort((a,b) => b.score - a.score)
  return notes.slice(0, 10).map(({name}) => {
    const {text,version,status,locked} = inspect(lib,name)
    return {name,text:text.slice(0,4000),version,status,locked}
  })
}

export function recall(lib: Library, query: string) {
  const index = inspect(lib)
  const selected = search(lib, query, true).slice(0, 5).map(note => {
    const {name} = note
    return note.status === 'stale' ? name + ' (revalidate before reuse)' : note.text
  }).join('\n').slice(0, 4000)
  return [index.text.slice(0, 2000), selected].filter(Boolean).join('\n')
}

export function manageTopic(lib: Library, name: string, version: string, action: 'lock'|'unlock'|'restore', revision?: string) {
  const note = inspect(lib, name)
  if (name === 'MEMORY.md' || note.version !== version) throw Error('Reload the topic before changing it')
  if (action === 'restore') {
    if (!revision || !note.history.includes(revision)) throw Error('Unknown revision')
    edit(lib, name, version, read(join(lib.dir, '.history', name, revision)))
    return
  }
  if (!note.files.includes(name)) throw Error('Unknown topic')
  const state = metadata(lib)
  state.locks = {...state.locks, [name]: action === 'lock'}
  persist(lib,state)
}

export function agentTopic(lib: Library, source: string, input: {
  action: string; name?: string; text?: string; version?: string
}) {
  const {action, name, text, version} = input
  if (action === 'search') return {...inspect(lib), results: search(lib, text ?? '')}
  if (!name || name === 'MEMORY.md') throw Error('Specify a project topic')
  const note = inspect(lib, name)
  const state = metadata(lib)
  if (!note.enabled || note.locked || state.removed?.includes(name)) throw Error('Learning disabled or topic protected')
  const path = pathFor(lib, name)
  if (action === 'save') {
    if (existsSync(path)) throw Error('Topic exists. Search before updating.')
  } else if (!note.files.includes(name) || note.version !== version) {
    throw Error('Search again and supply the current --revision')
  }
  const previous = state.entries[name]
  if (action === 'forget') {
    edit(lib, name, note.version, null)
    return inspect(lib)
  }
  if (action === 'feedback') {
    if (text !== 'success' && text !== 'failure') throw Error('Expected success or failure')
    if (!previous || previous.digest !== version) throw Error('Feedback requires managed experience')
    previous.failed = text === 'failure'
    if (!previous.failed) previous.successes = (previous.successes ?? 0) + 1
    persist(lib,state)
    return inspect(lib,name)
  }
  if (!['save','update'].includes(action) || !text?.trim() || text.length > 4000)
    throw Error('Provide a short project experience with --text (1-4000 characters)')
  if (sensitive.test(text) || sensitive.test(name)) throw Error('Remove sensitive data from project experience')
  const digest = hash(text)
  if (Object.entries(state.entries).some(([key,item]) => key !== name && item.digest === digest))
    throw Error('Duplicate experience')
  const files = previous?.files ?? ['package.json']
  const fingerprint = configHash(lib.root, files)
  if (action === 'update') snapshot(lib,name,note.text,note.source ?? 'user')
  state.entries[name] = {digest, source, files, fingerprint, agent:true}
  write(path,text)
  persist(lib,state)
  return inspect(lib,name)
}
