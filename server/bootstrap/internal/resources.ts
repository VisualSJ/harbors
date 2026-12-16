import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, stat, mkdir, writeFile, link, unlink, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  AgentEventEnvelope,
  SessionRecord,
  TaskRecord,
  TaskDelivery,
  RequestParams,
  RequestResults
} from '@harbor/contracts'
import { previewPage } from './preview-page.js'

type Query = RequestParams<'resource.read'>
type Chunk = RequestResults['resource.read']
type Sources = {
  dir: string
  brain?: string
  roots: () => string[]
  project?: (id: string) => string | undefined
  session: (id: string) => SessionRecord | undefined | null
  history: (id: string) => readonly AgentEventEnvelope[]
  task: (id: number) => TaskRecord | undefined
  delivery: (id: number, version: number) => TaskDelivery | undefined
  document: (id: number, ref: string, version?: number) => string
}
const images: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
}
const text =
  /^\.(?:txt|md|markdown|csv|tsv|json|jsonl|jsx?|tsx?|[cm][jt]s|py|go|rs|java|kt|swift|[ch](?:pp)?|css|scss|less|html?|vue|svelte|xml|yml|yaml|toml|sh|sql|diff|patch|map)$/i
const download =
  /^\.(?:pdf|zip|tgz|gz|tar|7z|glb|gltf|obj|fbx|stl|usdz|blend|mp[34]|webm|mov|m4[av]|wav|ogg|docx?|xlsx?|pptx?)$/i
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const block = 192 * 1024
const denied = () => {
  throw Error('Not an available resource')
}
function unavailable(message: string): never {
  throw Object.assign(Error(message), { name: 'ResourceError' })
}
function inside(root: string, file: string) {
  const rel = relative(root, file)
  return root !== sep && rel && !isAbsolute(rel) && !rel.split(sep).some((part) => part.startsWith('.'))
}

function normalize(src: string) {
  if (/^https?:\/\//i.test(src)) return src
  const path = src.replace(/^file:\/\//i, '').split(/[?#]/)[0]!
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}
export function resourceLinks(source: string) {
  const links = new Set<string>()
  for (const match of source.matchAll(
    /\]\(([^)\n]{1,4096})\)|<img\s[^>]*?\bsrc=["']([^"']+)["']|(?:^|[\s<\x60])((?:https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+|file:\/\/\/|\/(?:Users|home|tmp|private|var)\/)[^\s<>\x60"')，。]*)/gim
  )) {
    const path = normalize((match[1] ?? match[2] ?? match[3]!).trim())
    if (path && links.size < 256) links.add(path)
  }
  return links
}

async function read(file: string, root: string, offset: number, revision?: string, max = 128 * 1024 * 1024) {
  if (!inside(root, file) || (await lstat(root)).isSymbolicLink()) return denied()
  const canonical = await realpath(root)
  if ((await realpath(file)) !== join(canonical, relative(root, file))) return denied()
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const meta = await fd.stat()
    if (!meta.isFile() || meta.nlink !== 1 || offset > meta.size) return denied()
    if (meta.size > max) unavailable('文件过大，请通过其他方式传输')
    const verify = await stat(file)
    if (
      verify.dev !== meta.dev ||
      verify.ino !== meta.ino ||
      (await realpath(file)) !== join(canonical, relative(root, file))
    )
      return denied()
    const key = [meta.dev, meta.ino, meta.size, meta.mtimeMs, meta.ctimeMs].join('-')
    if (offset && key !== revision) unavailable('文件已变化，请重新打开')
    const buf = Buffer.alloc(Math.min(max < 128 * 1024 * 1024 ? max : block, meta.size - offset))
    if (buf.length && (await fd.read(buf, 0, buf.length, offset)).bytesRead !== buf.length) return denied()
    return { buf, revision: key, size: meta.size }
  } finally {
    await fd.close()
  }
}

export function createResources(src: Sources) {
  const brain = src.brain ?? join(homedir(), '.gemini', 'antigravity-cli', 'brain')
  const cache = new Map<string, { refs: Set<string>; cwd: string }>()
  const recent = new Map<string, string>()
  const pending = new Map<string, Promise<{ file: string; root: string }>>()
  const folder = (id: string) => join(src.dir, digest(id))
  function locate(path: string, cwd: string) {
    if (
      (!cwd && !isAbsolute(path)) ||
      !path ||
      path.includes('\0') ||
      path.includes('\\') ||
      path.startsWith('//')
    )
      return denied()
    const file = resolve(cwd, path)
    const ext = extname(file).toLowerCase()
    if (
      !(images[ext] || text.test(ext) || download.test(ext)) ||
      /(^|[\/_.-])(?:credentials?|secrets?|private[-_]?key|tokens?|auth\.json|id_rsa|mcp_config)([\/_.-]|$)/i.test(
        file
      )
    )
      return denied()
    const root =
      src.roots().find((root) => inside(root, file)) ??
      (/^[0-9a-f-]{36}\//i.test(relative(brain, file)) && inside(brain, file) ? brain : undefined)
    if (!root) return denied()
    return { file, root, ext }
  }

  function conversation(id: string, turn: string) {
    const s = src.session(id)
    if (!s) return denied()
    const key = JSON.stringify([id, turn])
    let scope = cache.get(key)
    if (!scope) {
      const messages = new Map<string, string>()
      for (const { event: e } of src.history(id)) {
        if (e.type === 'message.delta' && e.role === 'assistant' && e.turnId === turn)
          messages.set(e.messageId, (messages.get(e.messageId) ?? '') + e.delta)
      }
      scope = { refs: resourceLinks([...messages.values()].join('\n')), cwd: s.cwd }
      if (cache.size >= 128) cache.delete(cache.keys().next().value!)
      cache.set(key, scope)
    }
    return scope
  }

  function taskScope(id: number, version?: number, parent?: string) {
    const t = src.task(id)
    if (!t) return denied()
    const d = version ? src.delivery(id, version) : t.delivery
    const cwd = t.runs.at(-1)?.session
    const base = (d?.projectId ? src.project?.(d.projectId) : undefined) ?? (cwd ? src.session(cwd)?.cwd : undefined) ?? ''
    const refs = new Set<string>()
    if (parent?.startsWith('artifact://')) {
      const doc = d?.artifacts?.find((a) => a.type === 'markdown' && a.ref === parent)
      if (doc?.type !== 'markdown') return denied()
      return {
        refs: resourceLinks(src.document(id, parent, version)),
        cwd: doc.origin ? dirname(doc.origin) : base
      }
    }
    const notes = [d?.summary, ...(d?.reviewGuide ?? []), ...(d?.limitations ?? [])]
    if (!version)
      notes.push(
        t.pending,
        t.discussion,
        ...t.runs.map((r) => r.result),
        ...t.history.filter((h) => h.author === t.bot).map((h) => h.note)
      )
    for (const note of notes) if (note) for (const ref of resourceLinks(note)) refs.add(ref)
    for (const item of d?.artifacts ?? []) if ('url' in item) refs.add(item.url)
    return { refs, cwd: base }
  }

  // Publish complete snapshots atomically. A later turn may reuse the same pathname.
  function snapshot(q: Query, cwd: string) {
    const key = JSON.stringify([q.sessionId, q.turnId, q.parent, q.path])
    const current = pending.get(key)
    if (current) return current
    const job = saveSnapshot(q, cwd).finally(() => pending.delete(key))
    pending.set(key, job)
    return job
  }
  async function saveSnapshot(q: Query, cwd: string) {
    const dir = folder(q.sessionId!)
    const saved = join(dir, digest(JSON.stringify([q.turnId, q.parent, q.path])))
    try {
      await lstat(saved)
      return { file: saved, root: dir }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    const { file, root } = locate(q.path, cwd)
    const { buf } = await read(file, root, 0, undefined, 16 * 1024 * 1024)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const temp = join(dir, randomUUID())
    try {
      await writeFile(temp, buf, { flag: 'wx', mode: 0o600 })
      await link(temp, saved)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    } finally {
      await unlink(temp).catch(() => {})
    }
    return { file: saved, root: dir }
  }

  async function load(q: Query): Promise<Chunk> {
    const scope = q.sessionId
      ? conversation(q.sessionId, q.turnId!)
      : taskScope(q.taskId!, q.version, q.parent)
    const parent = q.parent?.startsWith('artifact://') ? undefined : q.parent
    if (!scope.refs.has(parent ?? q.path)) return denied()
    let cwd = scope.cwd
    if (parent) {
      if (!/\.(md|markdown)$/i.test(parent)) return denied()
      const doc = q.sessionId
        ? await snapshot({ ...q, path: parent, parent: undefined }, cwd)
        : locate(parent, cwd)
      const raw = await read(doc.file, doc.root, 0, undefined, 2 * 1024 * 1024)
      if (!resourceLinks(raw.buf.toString()).has(q.path)) return denied()
      cwd = dirname(resolve(cwd, parent))
    }
    if (/^https?:\/\//i.test(q.path)) return previewPage(q)
    const ext = extname(q.path).toLowerCase()
    let source
    if (q.sessionId && (images[ext] || /^\.(md|markdown)$/.test(ext))) {
      try {
        source = await snapshot(q, cwd)
      } catch (error) {
        if ((error as Error).name !== 'ResourceError') throw error
      }
    }
    source ??= locate(q.path, cwd)
    const value = await read(source.file, source.root, q.offset, q.revision)
    return {
      data: value.buf.toString('base64'),
      size: value.size,
      revision: value.revision,
      name: basename(q.path),
      mime: images[ext] ?? (text.test(ext) ? 'text/plain' : 'application/octet-stream')
    }
  }

  return {
    load,
    observe({ sessionId, event: e }: AgentEventEnvelope) {
      if (e.type !== 'message.delta' && e.type !== 'turn.finished') return
      const key = JSON.stringify([sessionId, e.turnId])
      cache.delete(key)
      if (e.type === 'message.delta') {
        if (e.role !== 'assistant') return
        const tail = recent.get(key) ?? ''
        if (tail === '*') return
        if (recent.size >= 256) recent.delete(recent.keys().next().value!)
        const sample = tail + e.delta
        recent.set(key, /\.(png|jpe?g|webp|gif|md|markdown|avif)/i.test(sample) ? '*' : sample.slice(-10))
        return
      }
      const turnId = e.turnId
      const capture = recent.get(key) === '*'
      recent.delete(key)
      if (!capture || e.outcome !== 'completed') return
      setImmediate(async () => {
        let scope
        try {
          scope = conversation(sessionId, turnId)
        } catch {
          return
        }
        for (const path of [...scope.refs]
          .filter((p) => /\.(png|jpe?g|webp|gif|md|markdown|avif)$/i.test(p))
          .slice(0, 24)) {
          try {
            if (!src.session(sessionId)) return
            await snapshot({ sessionId, turnId, path, offset: 0 }, scope.cwd)
          } catch {
            /* unavailable references are reported when opened */
          }
        }
      })
    },
    remove(id: string) {
      cache.clear()
      void rm(folder(id), { recursive: true, force: true }).catch(() => {})
    }
  }
}
