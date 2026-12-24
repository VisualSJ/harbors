import {
  VIDEO_MIME_BY_EXT,
  bareResource,
  canOpenResource,
  inlineDestination,
  isBlockedLocalOpenPath,
  isSensitiveResourcePath,
  type AgentEventEnvelope,
  type RequestParams,
  type RequestResults,
  type ResourceErrorCode,
  type ResourceMediaKind,
  type SessionRecord
} from '@harbor/contracts'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, stat, mkdir, writeFile, link, unlink, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { previewPage } from './preview-page.js'

type Query = RequestParams<'resource.read'>
type Chunk = RequestResults['resource.read']
type Sources = {
  dir: string
  brain?: string
  roots: () => string[]
  blockedPorts?: () => Iterable<number | string>
  session: (id: string) => SessionRecord | undefined | null
  history: (id: string) => readonly AgentEventEnvelope[]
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
const videos = VIDEO_MIME_BY_EXT
const text =
  /^\.(?:txt|md|markdown|csv|tsv|json|jsonl|jsx?|tsx?|[cm][jt]s|py|go|rs|java|kt|swift|[ch](?:pp)?|css|scss|less|html?|vue|svelte|xml|yml|yaml|toml|sh|sql|diff|patch|map)$/i
const plainName = /^(README|LICENSE|Dockerfile|Makefile)$/i
const download =
  /^\.(?:pdf|zip|tgz|gz|tar|7z|glb|gltf|obj|fbx|stl|usdz|blend|mp[34]|webm|mov|m4[av]|wav|ogg|docx?|xlsx?|pptx?)$/i
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const block = 192 * 1024
const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32'

export interface ResourceError extends Error {
  readonly name: 'ResourceError'
  readonly resourceCode?: ResourceErrorCode
  readonly details?: Record<string, unknown>
}

function unavailable(
  message: string,
  resourceCode?: ResourceErrorCode,
  details?: Record<string, unknown>
): never {
  throw Object.assign(Error(message), {
    name: 'ResourceError' as const,
    ...(resourceCode ? { resourceCode } : {}),
    ...(details || resourceCode ? { details: { ...(resourceCode ? { resourceCode } : {}), ...details } } : {})
  })
}

function compareKey(p: string): string {
  return caseInsensitive ? p.toLowerCase() : p
}

function isInsideRoot(root: string, file: string): boolean {
  if (!root || root === sep || /^[A-Za-z]:[\\/]?$/.test(root)) return false
  const rel = relative(compareKey(root), compareKey(file))
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

export function normalizeResourceRoots(entries: readonly string[], home = homedir()): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of entries) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.includes('\0')) continue
    const expanded =
      trimmed === '~' ? home : trimmed.startsWith('~/') ? join(home, trimmed.slice(2)) : trimmed
    if (!isAbsolute(expanded)) continue
    const normalized = resolve(expanded)
    if (normalized === sep || /^[A-Za-z]:[\\/]?$/.test(normalized)) continue
    const key = compareKey(normalized)
    if (!seen.has(key)) {
      seen.add(key)
      result.push(normalized)
    }
  }
  return result
}

export function parseEnvResourceRoots(raw: string | undefined, home = homedir()): string[] {
  if (!raw) return []
  return normalizeResourceRoots(raw.split(delimiter), home)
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
  function add(value?: string) {
    if (!value || links.size >= 256) return
    if (
      /^https?:\/\//i.test(value) &&
      !/^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?:[:/?#]|$)/i.test(value)
    )
      return
    links.add(normalize(value))
  }
  for (const match of source.matchAll(
    /\]\(|<img\s[^>]*?\bsrc=["']([^"']+)["']|\x60([^\x60\n]{1,4096})\x60/gim
  )) {
    if (match[2]) {
      if (/^(?:https?:\/\/|file:\/\/\/|\/|\.{1,2}\/)/i.test(match[2])) add(match[2])
    } else add(match[1] ?? inlineDestination(source, match.index + 2)?.value)
  }
  for (let i = 0; i < source.length && links.size < 256; i++) {
    const ref = bareResource(source, i)
    if (ref) {
      add(ref)
      i += ref.length - 1
    }
  }
  return links
}

async function read(
  file: string,
  root: string,
  offset: number,
  revision?: string,
  max = 128 * 1024 * 1024,
  validateOnly = false
) {
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(root)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' && root.startsWith('/Volumes/')) {
      return unavailable('授权目录不可用，请检查来源设备上的磁盘是否已挂载或目录是否已移动', 'VOLUME_UNAVAILABLE')
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return unavailable('没有权限访问授权目录，请检查系统文件权限设置', 'PERMISSION_DENIED')
    }
    throw error
  }

  let canonicalFile: string
  try {
    canonicalFile = await realpath(file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM') {
      return unavailable('没有权限读取该文件，请检查系统文件权限设置', 'PERMISSION_DENIED')
    }
    if (code === 'ELOOP') {
      return unavailable('符号链接循环或无法解析，已被安全策略拦截', 'SYMLINK_ESCAPE')
    }
    throw error
  }

  if (!isInsideRoot(canonicalRoot, canonicalFile)) {
    return unavailable('符号链接指向授权目录之外，已被安全策略拦截', 'SYMLINK_ESCAPE')
  }

  let fd: Awaited<ReturnType<typeof open>>
  try {
    fd = await open(canonicalFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM') {
      return unavailable('没有权限读取该文件，请检查系统文件权限设置', 'PERMISSION_DENIED')
    }
    if (code === 'ELOOP') {
      return unavailable('符号链接指向异常或发生变化，已被安全策略拦截', 'SYMLINK_ESCAPE')
    }
    throw error
  }
  try {
    const meta = await fd.stat()
    if (!meta.isFile()) {
      return unavailable('目标路径不是普通文件，无法读取', 'UNSUPPORTED_TYPE')
    }
    if (meta.nlink !== 1) {
      return unavailable('出于安全限制，暂不支持读取硬链接文件', 'PERMISSION_DENIED')
    }
    if (offset > meta.size) {
      return unavailable('文件读取偏移越界，请重新打开', 'FILE_CHANGED')
    }
    if (!validateOnly && meta.size > max) {
      return unavailable('文件过大，请通过其他方式传输', 'FILE_TOO_LARGE')
    }
    const verify = await stat(canonicalFile)
    if (
      verify.dev !== meta.dev ||
      verify.ino !== meta.ino ||
      compareKey(await realpath(canonicalFile)) !== compareKey(canonicalFile)
    ) {
      return unavailable('文件在读取过程中发生变化，请重新打开', 'FILE_CHANGED')
    }
    if (validateOnly) return { buf: Buffer.alloc(0), revision: '', size: meta.size }
    const key = [meta.dev, meta.ino, meta.size, meta.mtimeMs, meta.ctimeMs].join('-')
    if (offset && key !== revision) {
      return unavailable('文件已变化，请重新打开', 'FILE_CHANGED')
    }
    const buf = Buffer.alloc(Math.min(max < 128 * 1024 * 1024 ? max : block, meta.size - offset))
    if (buf.length && (await fd.read(buf, 0, buf.length, offset)).bytesRead !== buf.length) {
      return unavailable('文件读取中断，请重试', 'FILE_CHANGED')
    }
    return { buf, revision: key, size: meta.size }
  } finally {
    await fd.close()
  }
}

export function createResources(src: Sources) {
  const brain = resolve(src.brain ?? join(homedir(), '.gemini', 'antigravity-cli', 'brain'))
  const cache = new Map<string, { refs: Set<string>; cwd: string }>()
  const recent = new Map<string, string>()
  const pending = new Map<string, Promise<{ file: string; root: string }>>()
  const folder = (id: string) => join(src.dir, digest(id))

  function isInsideBrainUuid(brainRoot: string, candidate: string): boolean {
    if (!isInsideRoot(brainRoot, candidate)) return false
    const rel = relative(brainRoot, candidate).replace(/\\/g, '/')
    return /^[0-9a-f-]{36}\//i.test(rel)
  }

  async function locate(path: string, cwd: string, extraRoots: readonly string[] = []) {
    if (
      (!cwd && !isAbsolute(path)) ||
      !path ||
      path.includes('\0') ||
      path.includes('\\') ||
      path.startsWith('//')
    ) {
      return unavailable('文件路径格式无效', 'UNSUPPORTED_TYPE')
    }
    const file = resolve(cwd, path)
    if (isSensitiveResourcePath(file)) {
      return unavailable('敏感文件受安全策略保护，禁止读取', 'SENSITIVE_FILE')
    }
    const ext = extname(file).toLowerCase()
    if (!(images[ext] || videos[ext] || text.test(ext) || download.test(ext) || plainName.test(basename(file)))) {
      return unavailable('该文件类型暂不支持读取', 'UNSUPPORTED_TYPE')
    }

    const rawRoots = normalizeResourceRoots([...src.roots(), ...extraRoots])
    const resolvedRoots: Array<{ raw: string; canonical: string; exists: boolean; missingVolume: boolean }> = []
    for (const rawRoot of rawRoots) {
      try {
        resolvedRoots.push({
          raw: rawRoot,
          canonical: await realpath(rawRoot),
          exists: true,
          missingVolume: false
        })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        resolvedRoots.push({
          raw: rawRoot,
          canonical: rawRoot,
          exists: false,
          missingVolume: code === 'ENOENT' && rawRoot.startsWith('/Volumes/')
        })
      }
    }

    let canonicalBrain = brain
    let brainExists = false
    try {
      canonicalBrain = await realpath(brain)
      brainExists = true
    } catch {
      brainExists = false
    }

    const lexicalMatchedRoot = resolvedRoots.find(
      (r) => isInsideRoot(r.raw, file) || isInsideRoot(r.canonical, file)
    )
    const lexicalInBrain = isInsideBrainUuid(brain, file) || isInsideBrainUuid(canonicalBrain, file)

    try {
      const canonicalFile = await realpath(file)
      if (isSensitiveResourcePath(canonicalFile)) {
        return unavailable('敏感文件受安全策略保护，禁止读取', 'SENSITIVE_FILE')
      }
      const matched = resolvedRoots.find((r) => r.exists && isInsideRoot(r.canonical, canonicalFile))
      if (matched) {
        return { file: canonicalFile, root: matched.canonical, ext }
      }
      if (brainExists && isInsideBrainUuid(canonicalBrain, canonicalFile)) {
        return { file: canonicalFile, root: canonicalBrain, ext }
      }
      if (lexicalMatchedRoot || lexicalInBrain) {
        return unavailable('符号链接指向授权目录之外，已被安全策略拦截', 'SYMLINK_ESCAPE')
      }
      return unavailable(
        '目录未授权，请在来源设备添加对应项目、在设置中配置授权目录或配置 HARBOR_RESOURCE_ROOTS',
        'UNAUTHORIZED_ROOT',
        { suggestedRoot: dirname(file) }
      )
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EACCES' || code === 'EPERM') {
        return unavailable('没有权限读取该文件，请检查系统文件权限设置', 'PERMISSION_DENIED')
      }
      if (code === 'ELOOP') {
        return unavailable('符号链接循环或无法解析，已被安全策略拦截', 'SYMLINK_ESCAPE')
      }
      if (code === 'ENOENT') {
        if (lexicalMatchedRoot?.missingVolume) {
          return unavailable('授权目录不可用，请检查来源设备上的磁盘是否已挂载或目录是否已移动', 'VOLUME_UNAVAILABLE')
        }
        let parentCanonical: string | null = null
        try {
          parentCanonical = await realpath(dirname(file))
        } catch {
          parentCanonical = null
        }
        const candidate = parentCanonical ? join(parentCanonical, basename(file)) : file
        const insideAuthorized =
          Boolean(lexicalMatchedRoot) ||
          lexicalInBrain ||
          resolvedRoots.some((r) => r.exists && isInsideRoot(r.canonical, candidate)) ||
          (brainExists && isInsideBrainUuid(canonicalBrain, candidate))
        if (!insideAuthorized) {
          return unavailable(
            '目录未授权，请在来源设备添加对应项目、在设置中配置授权目录或配置 HARBOR_RESOURCE_ROOTS',
            'UNAUTHORIZED_ROOT',
            { suggestedRoot: dirname(file) }
          )
        }
        throw error
      }
      throw error
    }
  }

  function conversation(id: string, turn: string) {
    const s = src.session(id)
    if (!s) return unavailable('会话不存在或已删除，无法读取该资源', 'NOT_FOUND')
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

  // Publish complete snapshots atomically. A later turn may reuse the same pathname.
  function snapshot(q: Query, cwd: string, extraRoots: readonly string[] = []) {
    const key = JSON.stringify([q.sessionId, q.turnId, q.parent, q.path])
    const current = pending.get(key)
    if (current) return current
    const job = saveSnapshot(q, cwd, extraRoots).finally(() => pending.delete(key))
    pending.set(key, job)
    return job
  }

  async function saveSnapshot(q: Query, cwd: string, extraRoots: readonly string[] = []) {
    const dir = folder(q.sessionId)
    const saved = join(dir, digest(JSON.stringify([q.turnId, q.parent, q.path])))
    try {
      await lstat(saved)
      return { file: saved, root: dir }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    const { file, root } = await locate(q.path, cwd, extraRoots)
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

  async function resolveReference(q: Query) {
    if (!q.sessionId || !q.turnId) {
      return unavailable('缺少会话或轮次信息，无法定位资源引用', 'UNREFERENCED')
    }
    const scope = conversation(q.sessionId, q.turnId)
    const parent = q.parent?.startsWith('artifact://') ? undefined : q.parent
    if (!scope.refs.has(parent ?? q.path)) {
      return unavailable('当前消息中未找到该资源引用，请检查链接', 'UNREFERENCED')
    }
    const sessionCwd = scope.cwd
    const extraRoots = sessionCwd && isAbsolute(sessionCwd) ? [sessionCwd] : []
    let cwd = sessionCwd
    if (parent) {
      if (!/\.(md|markdown)$/i.test(parent)) {
        return unavailable('仅支持从 Markdown 文档中解析相对资源引用', 'UNSUPPORTED_TYPE')
      }
      const doc = await snapshot({ ...q, path: parent, parent: undefined }, cwd, extraRoots)
      const raw = await read(doc.file, doc.root, 0, undefined, 2 * 1024 * 1024)
      if (!resourceLinks(raw.buf.toString()).has(q.path)) {
        return unavailable('父文档中未找到该资源引用，请检查链接', 'UNREFERENCED')
      }
      cwd = dirname(resolve(cwd, parent))
    }
    return { cwd, extraRoots }
  }

  // Local Finder / default-app actions are decoupled from remote roots() allow-list,
  // while still strictly enforcing message reference, existence, symlink & executable-file safety.
  async function localFile(q: Query, action: 'open' | 'reveal') {
    const { cwd } = await resolveReference(q)
    if (
      (!cwd && !isAbsolute(q.path)) ||
      !q.path ||
      q.path.includes('\0') ||
      q.path.includes('\\') ||
      q.path.startsWith('//')
    ) {
      return unavailable('文件路径格式无效', 'UNSUPPORTED_TYPE')
    }
    const file = resolve(cwd, q.path)
    let lst: Awaited<ReturnType<typeof lstat>>
    try {
      lst = await lstat(file)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        return unavailable('原文件不存在，请检查文件是否已被移动或删除', 'NOT_FOUND')
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return unavailable('没有权限访问该文件，请检查系统文件权限设置', 'PERMISSION_DENIED')
      }
      throw error
    }
    if (lst.isSymbolicLink()) {
      return unavailable('出于安全限制，不支持直接定位或打开符号链接文件', 'SYMLINK_ESCAPE')
    }
    let canonicalFile: string
    try {
      canonicalFile = await realpath(file)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        return unavailable('原文件不存在，请检查文件是否已被移动或删除', 'NOT_FOUND')
      }
      if (code === 'ELOOP') {
        return unavailable('符号链接循环或无法解析，已被安全策略拦截', 'SYMLINK_ESCAPE')
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return unavailable('没有权限访问该文件，请检查系统文件权限设置', 'PERMISSION_DENIED')
      }
      throw error
    }
    if (action === 'reveal') {
      if (!lst.isFile() && !lst.isDirectory()) {
        return unavailable('目标路径不是普通文件或目录，无法在访达中显示', 'UNSUPPORTED_TYPE')
      }
      return file
    }
    // action === 'open'
    if (!lst.isFile()) {
      return unavailable('出于安全限制，无法用默认应用直接打开目录或应用包', 'BLOCKED_OPEN')
    }
    if (isSensitiveResourcePath(file) || isSensitiveResourcePath(canonicalFile)) {
      return unavailable('敏感凭证或私密配置文件受安全策略保护，禁止直接打开', 'SENSITIVE_FILE')
    }
    if (isBlockedLocalOpenPath(file) || isBlockedLocalOpenPath(canonicalFile)) {
      return unavailable('出于安全限制，不允许直接用默认应用打开可执行文件、脚本或安装包', 'BLOCKED_OPEN')
    }
    if (!canOpenResource(file) && (lst.mode & 0o111) !== 0) {
      return unavailable('出于安全限制，不允许直接打开带有可执行权限的文件', 'BLOCKED_OPEN')
    }
    return file
  }

  async function load(q: Query): Promise<Chunk> {
    const { cwd, extraRoots } = await resolveReference(q)
    if (/^https?:\/\//i.test(q.path)) {
      return previewPage(q, src.blockedPorts ? { getBlockedPorts: src.blockedPorts } : undefined)
    }
    const ext = extname(q.path).toLowerCase()
    let source
    if (images[ext] || /^\.(md|markdown)$/.test(ext)) {
      try {
        source = await snapshot(q, cwd, extraRoots)
      } catch (error) {
        if ((error as ResourceError).name !== 'ResourceError' || (error as ResourceError).resourceCode !== 'FILE_TOO_LARGE') {
          throw error
        }
      }
    }
    source ??= await locate(q.path, cwd, extraRoots)
    const value = await read(source.file, source.root, q.offset, q.revision)
    const imageMime = images[ext]
    const videoMime = videos[ext]
    const isText = text.test(ext) || plainName.test(basename(q.path))
    const kind: ResourceMediaKind = imageMime
      ? 'image'
      : videoMime
        ? 'video'
        : isText
          ? 'text'
          : 'binary'
    return {
      data: value.buf.toString('base64'),
      size: value.size,
      revision: value.revision,
      name: basename(q.path),
      mime: imageMime ?? videoMime ?? (isText ? 'text/plain' : 'application/octet-stream'),
      kind
    }
  }

  let closed = false
  let pendingOps: Promise<void> = Promise.resolve()
  function trackOp(run: () => Promise<void>): void {
    const p = run().catch(() => {})
    pendingOps = pendingOps.then(() => p)
  }

  return {
    localFile,
    load,
    observe({ sessionId, event: e }: AgentEventEnvelope) {
      if (closed) return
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
      trackOp(
        () =>
          new Promise<void>((resolveOp) => {
            setImmediate(async () => {
              try {
                if (closed) return
                let scope
                try {
                  scope = conversation(sessionId, turnId)
                } catch {
                  return
                }
                const extraRoots = scope.cwd && isAbsolute(scope.cwd) ? [scope.cwd] : []
                for (const path of [...scope.refs]
                  .filter((p) => /\.(png|jpe?g|webp|gif|md|markdown|avif)$/i.test(p))
                  .slice(0, 24)) {
                  if (closed) return
                  try {
                    if (!src.session(sessionId)) return
                    await snapshot({ sessionId, turnId, path, offset: 0 }, scope.cwd, extraRoots)
                  } catch {
                    /* unavailable references are reported when opened */
                  }
                }
              } finally {
                resolveOp()
              }
            })
          })
      )
    },
    remove(id: string) {
      cache.clear()
      if (closed) return
      trackOp(() => rm(folder(id), { recursive: true, force: true }))
    },
    async close(): Promise<void> {
      closed = true
      await pendingOps
    }
  }
}
