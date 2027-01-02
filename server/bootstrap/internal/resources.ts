import {
  AUDIO_MIME_BY_EXT,
  IMAGE_MIME_BY_EXT,
  PDF_MIME,
  READABLE_DOWNLOAD_EXT_RE,
  READABLE_PLAIN_BASENAME_RE,
  READABLE_TEXT_EXT_RE,
  VIDEO_MIME_BY_EXT,
  bareResource,
  canOpenResource,
  extractToolCallFilePaths,
  inlineDestination,
  localImageResourcePath,
  isBlockedLocalOpenPath,
  isSensitiveResourcePath,
  matchInlineCodeResource,
  parseResourceRef,
  temporaryScope,
  tokenizePromptResources,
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
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { previewPage } from './preview-page.js'

// Session-bound reads already include the referencing session's cwd. A
// temporary grant must never expand the host-wide automatic preview roots.
export function sharedSessionRoots(sessions: readonly SessionRecord[]) {
  return sessions.filter(s => s.management !== 'archived' && s.cwd &&
    s.workspaceId !== temporaryScope(s.sessionId)).map(s => s.cwd)
}

type Query = RequestParams<'resource.read'>
type Chunk = RequestResults['resource.read']
type Sources = {
  dir: string
  harborHome?: string
  brain?: string
  roots: () => string[]
  blockedPorts?: () => Iterable<number | string>
  session: (id: string) => SessionRecord | undefined | null
  history: (id: string) => readonly AgentEventEnvelope[]
}
const images = IMAGE_MIME_BY_EXT
const videos = VIDEO_MIME_BY_EXT
const audios = AUDIO_MIME_BY_EXT
const text = READABLE_TEXT_EXT_RE
const plainName = READABLE_PLAIN_BASENAME_RE
const download = READABLE_DOWNLOAD_EXT_RE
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

export function normalizeResourcePath(src: string): string {
  if (/^https?:\/\//i.test(src)) return src
  let raw = parseResourceRef(src).path
  if (/^file:\/\//i.test(raw)) {
    raw = raw.replace(/^file:\/\//i, '')
    if (/^localhost\//i.test(raw)) raw = raw.slice('localhost'.length)
  }
  const clean = raw.split(/[?#]/)[0]!
  const parsed = parseResourceRef(clean).path
  try {
    return decodeURIComponent(parsed)
  } catch {
    return parsed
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
    const normalized = localImageResourcePath(value) ?? normalizeResourcePath(value)
    if (normalized) links.add(normalized)
  }
  for (const match of source.matchAll(
    /\]\(|<img\s[^>]*?\bsrc=["']([^"']+)["']|\x60([^\x60\n]{1,4096})\x60/gim
  )) {
    if (match[2]) {
      const codeRef = matchInlineCodeResource(match[2])
      if (codeRef) {
        add(codeRef.path)
      } else if (/^(?:https?:\/\/|file:\/\/\/|\/|\.{1,2}\/)/i.test(match[2])) {
        add(match[2])
      }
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

function promptAndToolLinks(userPrompts: readonly string[], toolPaths: readonly string[]): Set<string> {
  const links = new Set<string>()
  const add = (value?: string) => {
    if (!value || links.size >= 256) return
    if (
      /^https?:\/\//i.test(value) &&
      !/^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?:[:/?#]|$)/i.test(value)
    )
      return
    const normalized = normalizeResourcePath(value)
    if (normalized) links.add(normalized)
  }
  for (const prompt of userPrompts) {
    for (const seg of tokenizePromptResources(prompt)) {
      if (seg.type === 'resource') add(seg.path)
    }
  }
  for (const tp of toolPaths) {
    add(tp)
  }
  return links
}

function isSystemTopAlias(candidate: string): boolean {
  return process.platform === 'darwin' && (candidate === '/var' || candidate === '/tmp' || candidate === '/etc')
}

async function hasSymlinkAlongPath(absPath: string): Promise<boolean> {
  const chain: string[] = []
  let cur = resolve(absPath)
  while (true) {
    const parent = dirname(cur)
    if (parent === cur) break
    chain.push(cur)
    cur = parent
  }
  for (let i = chain.length - 1; i >= 0; i--) {
    const segmentPath = chain[i]!
    if (isSystemTopAlias(segmentPath)) continue
    const st = await lstat(segmentPath)
    if (st.isSymbolicLink()) return true
  }
  return false
}

async function read(
  file: string,
  root: string | null,
  offset: number,
  revision: string | undefined,
  max = 128 * 1024 * 1024,
  metaOnly = false,
  checkSensitive?: (candidate: string) => boolean
) {
  let canonicalRoot: string | null = null
  if (root !== null) {
    try {
      canonicalRoot = await realpath(root)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' && root.startsWith('/Volumes/')) {
        return unavailable('工作区所在磁盘未挂载或目录不可用，请检查来源设备磁盘挂载状态', 'VOLUME_UNAVAILABLE')
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return unavailable('没有权限访问工作区目录，请检查系统文件权限设置', 'PERMISSION_DENIED')
      }
      throw error
    }
  } else {
    try {
      if (await hasSymlinkAlongPath(file)) {
        return unavailable('出于安全限制，工作区外路径不支持通过符号链接读取', 'SYMLINK_ESCAPE')
      }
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

  if (checkSensitive && (checkSensitive(file) || checkSensitive(canonicalFile))) {
    return unavailable('敏感文件受安全策略保护，禁止读取', 'SENSITIVE_FILE')
  }

  if (canonicalRoot !== null && !isInsideRoot(canonicalRoot, canonicalFile)) {
    return unavailable('符号链接指向工作区目录之外，已被安全策略拦截', 'SYMLINK_ESCAPE')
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
    if (meta.size > max) {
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
    const key = [meta.dev, meta.ino, meta.size, meta.mtimeMs, meta.ctimeMs].join('-')
    if (offset && key !== revision) {
      return unavailable('文件已变化，请重新打开', 'FILE_CHANGED')
    }
    if (metaOnly) return { buf: Buffer.alloc(0), revision: key, size: meta.size }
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
  const cache = new Map<string, { refs: Set<string>; assistantRefs: Set<string>; cwd: string }>()
  const recent = new Map<string, string>()
  const pending = new Map<string, Promise<{ file: string; root: string }>>()
  const folder = (id: string) => join(src.dir, digest(id))
  const sensitiveOptions = src.harborHome ? { harborHome: src.harborHome } : undefined
  const isSensitive = (candidate: string) => isSensitiveResourcePath(candidate, sensitiveOptions)

  function isInsideBrainUuid(brainRoot: string, candidate: string): boolean {
    if (!isInsideRoot(brainRoot, candidate)) return false
    const rel = relative(brainRoot, candidate).replace(/\\/g, '/')
    return /^[0-9a-f-]{36}\//i.test(rel)
  }

  async function locate(
    rawPath: string,
    cwd: string,
    extraRoots: readonly string[] = [],
    options?: { readonly requireSafeRoot?: boolean }
  ): Promise<{ file: string; root: string | null; ext: string }> {
    const clean = normalizeResourcePath(rawPath)
    if (
      (!cwd && !isAbsolute(clean) && !clean.startsWith('~/')) ||
      !clean ||
      clean.includes('\0') ||
      clean.includes('\\') ||
      clean.startsWith('//')
    ) {
      return unavailable('文件路径格式无效', 'UNSUPPORTED_TYPE')
    }
    const expanded = clean.startsWith('~/') ? join(homedir(), clean.slice(2)) : clean
    const isRelativeRef = !isAbsolute(expanded)
    const file = resolve(cwd, expanded)
    if (isSensitive(file)) {
      return unavailable('敏感文件受安全策略保护，禁止读取', 'SENSITIVE_FILE')
    }
    const ext = extname(file).toLowerCase()
    if (
      !(
        images[ext] ||
        videos[ext] ||
        audios[ext] ||
        text.test(ext) ||
        download.test(ext) ||
        plainName.test(basename(file))
      )
    ) {
      return unavailable('该文件类型暂不支持读取', 'UNSUPPORTED_TYPE')
    }

    if (isRelativeRef) {
      const resolvedCwd = cwd ? resolve(cwd) : ''
      if (!resolvedCwd || (!isInsideRoot(resolvedCwd, file) && compareKey(resolvedCwd) !== compareKey(file))) {
        return unavailable('相对路径越出当前会话工作目录，已被安全策略拦截', 'SYMLINK_ESCAPE')
      }
    }

    const harborSafeRoots = src.harborHome
      ? [
          join(src.harborHome, 'bots'),
          join(src.harborHome, 'worktrees'),
          join(src.harborHome, 'data', 'chat-inputs'),
          join(src.harborHome, 'data', 'chat-attachments'),
          join(src.harborHome, 'data', 'conversation-assets')
        ]
      : []
    const rawRoots = normalizeResourceRoots([...src.roots(), src.dir, ...harborSafeRoots, ...extraRoots])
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
      if (isSensitive(canonicalFile)) {
        return unavailable('敏感文件受安全策略保护，禁止读取', 'SENSITIVE_FILE')
      }
      const matched = resolvedRoots.find((r) => r.exists && isInsideRoot(r.canonical, canonicalFile))
      if (matched) {
        return { file: canonicalFile, root: matched.canonical, ext }
      }
      if (brainExists && isInsideBrainUuid(canonicalBrain, canonicalFile)) {
        return { file: canonicalFile, root: canonicalBrain, ext }
      }
      if (lexicalMatchedRoot || lexicalInBrain || isRelativeRef) {
        return unavailable('符号链接指向工作区目录之外，已被安全策略拦截', 'SYMLINK_ESCAPE')
      }
      if (options?.requireSafeRoot) {
        return unavailable(
          '工作区外文件不支持后台快照或自动内联加载，请点击直接预览',
          'OUTSIDE_WORKSPACE'
        )
      }
      if (await hasSymlinkAlongPath(file)) {
        return unavailable('出于安全限制，工作区外路径不支持通过符号链接读取', 'SYMLINK_ESCAPE')
      }
      return { file, root: null, ext }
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
          return unavailable('工作区所在磁盘未挂载或目录不可用，请检查来源设备磁盘挂载状态', 'VOLUME_UNAVAILABLE')
        }
        if (options?.requireSafeRoot) {
          let parentCanonical: string | null = null
          try {
            parentCanonical = await realpath(dirname(file))
          } catch {
            parentCanonical = null
          }
          const candidate = parentCanonical ? join(parentCanonical, basename(file)) : file
          const insideSafeRoot =
            Boolean(lexicalMatchedRoot) ||
            lexicalInBrain ||
            resolvedRoots.some((r) => r.exists && isInsideRoot(r.canonical, candidate)) ||
            (brainExists && isInsideBrainUuid(canonicalBrain, candidate))
          if (!insideSafeRoot) {
            return unavailable(
              '工作区外文件不支持后台快照或自动内联加载，请点击直接预览',
              'OUTSIDE_WORKSPACE'
            )
          }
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
      const userPrompts: string[] = []
      const toolPaths: string[] = []
      for (const { event: e } of src.history(id)) {
        if (e.type === 'message.delta' && e.role === 'assistant' && e.turnId === turn) {
          messages.set(e.messageId, (messages.get(e.messageId) ?? '') + e.delta)
        } else if (e.type === 'turn.started' && e.turnId === turn && e.userPrompt) {
          userPrompts.push(e.userPrompt)
        } else if (e.type === 'tool.started' && e.turnId === turn) {
          for (const tp of extractToolCallFilePaths(e.toolName, e.toolKind, e.input)) {
            toolPaths.push(tp)
          }
        }
      }
      const assistantRefs = resourceLinks([...messages.values()].join('\n'))
      const extraRefs = promptAndToolLinks(userPrompts, toolPaths)
      const refs = new Set<string>([...assistantRefs, ...extraRefs])
      scope = { refs, assistantRefs, cwd: s.cwd }
      if (cache.size >= 128) cache.delete(cache.keys().next().value!)
      cache.set(key, scope)
    }
    return scope
  }

  // Publish complete snapshots atomically. Only inherent safe-root files may be snapshotted.
  function snapshot(q: Query, cwd: string, extraRoots: readonly string[] = []) {
    const cleanPath = normalizeResourcePath(q.path)
    const cleanParent = q.parent ? normalizeResourcePath(q.parent) : undefined
    const key = JSON.stringify([q.sessionId, q.turnId, cleanParent, cleanPath])
    const current = pending.get(key)
    if (current) return current
    const job = saveSnapshot({ ...q, path: cleanPath, parent: cleanParent }, cwd, extraRoots).finally(() =>
      pending.delete(key)
    )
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
    const { file, root } = await locate(q.path, cwd, extraRoots, { requireSafeRoot: true })
    const { buf } = await read(file, root, 0, undefined, 16 * 1024 * 1024, false, isSensitive)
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
    const rawParent = q.parent?.startsWith('artifact://') ? undefined : q.parent
    const cleanParent = rawParent ? normalizeResourcePath(rawParent) : undefined
    const cleanPath = normalizeResourcePath(q.path)
    if (!scope.refs.has(cleanParent ?? cleanPath)) {
      return unavailable('当前消息中未找到该资源引用，请检查链接', 'UNREFERENCED')
    }
    const sessionCwd = scope.cwd
    const extraRoots = sessionCwd && isAbsolute(sessionCwd) ? [sessionCwd] : []
    let cwd = sessionCwd
    if (cleanParent) {
      if (!/\.(md|markdown)$/i.test(cleanParent)) {
        return unavailable('仅支持从 Markdown 文档中解析相对资源引用', 'UNSUPPORTED_TYPE')
      }
      let rawBuf: Buffer
      try {
        const doc = await snapshot({ ...q, path: cleanParent, parent: undefined }, cwd, extraRoots)
        rawBuf = (await read(doc.file, doc.root, 0, undefined, 2 * 1024 * 1024, false, isSensitive)).buf
      } catch (err) {
        if (
          q.autoInline === true ||
          (err as ResourceError).name !== 'ResourceError' ||
          (err as ResourceError).resourceCode !== 'OUTSIDE_WORKSPACE'
        ) {
          throw err
        }
        const directDoc = await locate(cleanParent, cwd, extraRoots, { requireSafeRoot: false })
        rawBuf = (await read(directDoc.file, directDoc.root, 0, undefined, 2 * 1024 * 1024, false, isSensitive)).buf
      }
      if (!resourceLinks(rawBuf.toString()).has(cleanPath)) {
        return unavailable('父文档中未找到该资源引用，请检查链接', 'UNREFERENCED')
      }
      const expandedParent = cleanParent.startsWith('~/')
        ? join(homedir(), cleanParent.slice(2))
        : cleanParent
      cwd = dirname(resolve(cwd, expandedParent))
    }
    return { cwd, extraRoots, cleanPath, cleanParent }
  }

  // Local Finder / default-app actions are decoupled from remote roots() allow-list,
  // while still strictly enforcing message reference, existence, symlink & executable-file safety.
  async function localFile(q: Query, action: 'open' | 'reveal') {
    const { cwd, cleanPath } = await resolveReference(q)
    if (
      (!cwd && !isAbsolute(cleanPath) && !cleanPath.startsWith('~/')) ||
      !cleanPath ||
      cleanPath.includes('\0') ||
      cleanPath.includes('\\') ||
      cleanPath.startsWith('//')
    ) {
      return unavailable('文件路径格式无效', 'UNSUPPORTED_TYPE')
    }
    const expanded = cleanPath.startsWith('~/') ? join(homedir(), cleanPath.slice(2)) : cleanPath
    const file = resolve(cwd, expanded)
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
    if (isSensitive(file) || isSensitive(canonicalFile)) {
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
    const requireSafeRoot = q.autoInline === true
    const { cwd, extraRoots, cleanPath, cleanParent } = await resolveReference(q)
    if (/^https?:\/\//i.test(cleanPath)) {
      return previewPage(
        { ...q, path: cleanPath, parent: cleanParent },
        src.blockedPorts ? { getBlockedPorts: src.blockedPorts } : undefined
      )
    }
    const ext = extname(cleanPath).toLowerCase()
    let source: { file: string; root: string | null } | undefined
    if (!q.metaOnly && (images[ext] || /^\.(md|markdown)$/.test(ext))) {
      try {
        source = await snapshot({ ...q, path: cleanPath, parent: cleanParent }, cwd, extraRoots)
      } catch (error) {
        const resErr = error as ResourceError
        const canFallbackDirect =
          resErr.name === 'ResourceError' &&
          (resErr.resourceCode === 'FILE_TOO_LARGE' ||
            (!requireSafeRoot && resErr.resourceCode === 'OUTSIDE_WORKSPACE'))
        if (!canFallbackDirect) {
          throw error
        }
      }
    } else if (q.metaOnly && (images[ext] || /^\.(md|markdown)$/.test(ext))) {
      const dir = folder(q.sessionId)
      const saved = join(dir, digest(JSON.stringify([q.turnId, cleanParent, cleanPath])))
      try {
        await lstat(saved)
        source = { file: saved, root: dir }
      } catch {
        source = undefined
      }
    }
    source ??= await locate(cleanPath, cwd, extraRoots, { requireSafeRoot })
    const isSnapshottedAsset = source.root === folder(q.sessionId)
    const value = await read(
      source.file,
      source.root,
      q.offset,
      q.revision,
      128 * 1024 * 1024,
      Boolean(q.metaOnly),
      isSnapshottedAsset ? undefined : isSensitive
    )
    const imageMime = images[ext]
    const videoMime = videos[ext]
    const audioMime = audios[ext]
    const isPdf = ext === '.pdf'
    const isText = text.test(ext) || plainName.test(basename(cleanPath))
    const kind: ResourceMediaKind = imageMime
      ? 'image'
      : videoMime
        ? 'video'
        : audioMime
          ? 'audio'
          : isPdf
            ? 'pdf'
            : isText
              ? 'text'
              : 'binary'
    const mime =
      imageMime ??
      videoMime ??
      audioMime ??
      (isPdf ? PDF_MIME : isText ? 'text/plain' : 'application/octet-stream')
    return {
      data: q.metaOnly ? '' : value.buf.toString('base64'),
      size: value.size,
      revision: value.revision,
      name: basename(cleanPath),
      mime,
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
      if (
        e.type !== 'message.delta' &&
        e.type !== 'turn.finished' &&
        e.type !== 'turn.started' &&
        e.type !== 'tool.started'
      ) {
        return
      }
      const key = JSON.stringify([sessionId, e.turnId])
      cache.delete(key)
      if (e.type === 'turn.started' || e.type === 'tool.started') return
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
                for (const path of [...scope.assistantRefs]
                  .filter((p) => /\.(png|jpe?g|webp|gif|md|markdown|avif)$/i.test(p))
                  .slice(0, 24)) {
                  if (closed) return
                  try {
                    if (!src.session(sessionId)) return
                    await snapshot({ sessionId, turnId, path, offset: 0 }, scope.cwd, extraRoots)
                  } catch {
                    /* outside-workspace or unavailable references are not auto-snapshotted */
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
