// Return the original spelling. Decode local paths only at the read boundary.
export interface ResourceLineRange {
  readonly startLine: number
  readonly endLine?: number
  readonly column?: number
}

export interface ParsedResourceRef {
  readonly raw: string
  readonly path: string
  readonly lineRange?: ResourceLineRange
}

export type ResourceMediaKind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'binary'

export type ResourceErrorCode =
  | 'OUTSIDE_WORKSPACE'
  | 'SYMLINK_ESCAPE'
  | 'SENSITIVE_FILE'
  | 'UNSUPPORTED_TYPE'
  | 'UNREFERENCED'
  | 'NOT_FOUND'
  | 'PERMISSION_DENIED'
  | 'BLOCKED_OPEN'
  | 'FILE_TOO_LARGE'
  | 'FILE_CHANGED'
  | 'VOLUME_UNAVAILABLE'

export const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
})

export const VIDEO_MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4'
})

export const AUDIO_MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg'
})

export const PDF_MIME = 'application/pdf'

export const READABLE_TEXT_EXT_RE =
  /^\.(?:txt|log|md|markdown|csv|tsv|json|jsonl|jsx?|tsx?|[cm][jt]s|py|rb|go|rs|java|kt|swift|cs|php|[ch](?:pp)?|css|scss|less|html?|vue|svelte|xml|yml|yaml|toml|sh|sql|diff|patch|map|lua|scala|dart)$/i

export const READABLE_PLAIN_BASENAME_RE = /^(?:README|LICENSE|Dockerfile|Makefile)$/i

export const READABLE_DOWNLOAD_EXT_RE =
  /^\.(?:pdf|zip|tgz|gz|tar|7z|glb|gltf|obj|fbx|stl|usdz|blend|mp[34]|webm|mov|m4[av]|wav|ogg|docx?|xlsx?|pptx?)$/i

export const KNOWN_ABSOLUTE_ROOT_PREFIX_RE =
  /^\/(?:Users|Volumes|home|tmp|private|var|mnt|opt|workspace|workspaces|srv|root|app|data|code|project|projects)\//

const EXPLICIT_LOCAL_PREFIX_RE =
  /^(?:file:\/\/\/|\.{1,2}\/|\/(?:Users|Volumes|home|tmp|private|var|mnt|opt|workspace|workspaces|srv|root|app|data|code|project|projects)\/)/i

const EXPLICIT_LOCAL_TAIL_RE =
  /(?:\.\w{1,10}|\/(?:README|LICENSE|Dockerfile|Makefile))(?:[?#].*)?$/i

const DOMAIN_LIKE_SEGMENT_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i
const SAFE_RELATIVE_SEGMENT_RE = /^[A-Za-z0-9._@+\-\u00A0-\uFFFF()[\]]+$/

function cleanExtOf(filePath: string): string {
  const clean = (filePath.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '')
  const slash = clean.lastIndexOf('/')
  const base = slash >= 0 ? clean.slice(slash + 1) : clean
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

function cleanBaseOf(filePath: string): string {
  const clean = (filePath.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '')
  const slash = clean.lastIndexOf('/')
  return slash >= 0 ? clean.slice(slash + 1) : clean
}

export function isLoopbackUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return ['127.0.0.1', '0.0.0.0', 'localhost', '[::1]'].includes(parsed.hostname)
  } catch {
    return false
  }
}

export function parseResourceRef(raw: string): ParsedResourceRef {
  const trimmed = raw.trim()
  if (!trimmed || /^https?:\/\//i.test(trimmed)) {
    return { raw: trimmed, path: trimmed }
  }

  const hashMatch = /^(.+?)#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(trimmed)
  if (hashMatch) {
    const base = hashMatch[1]!
    const first = Number.parseInt(hashMatch[2]!, 10)
    const second = hashMatch[3] ? Number.parseInt(hashMatch[3], 10) : undefined
    if (base && !base.endsWith('/') && Number.isInteger(first) && first >= 1) {
      const startLine = second && second >= 1 ? Math.min(first, second) : first
      const endLine = second && second >= 1 && second !== first ? Math.max(first, second) : undefined
      return {
        raw: trimmed,
        path: base,
        lineRange: endLine ? { startLine, endLine } : { startLine }
      }
    }
  }

  if (!trimmed.includes('#') && !trimmed.includes('?')) {
    const colonMatch = /^(.+?):(\d+)(?::(\d+)|-(\d+))?$/.exec(trimmed)
    if (colonMatch) {
      const base = colonMatch[1]!
      const first = Number.parseInt(colonMatch[2]!, 10)
      const col = colonMatch[3] ? Number.parseInt(colonMatch[3], 10) : undefined
      const second = colonMatch[4] ? Number.parseInt(colonMatch[4], 10) : undefined
      if (
        base &&
        !base.endsWith('/') &&
        !base.endsWith('[') &&
        !/^[a-z][\w+.-]*:$/i.test(base) &&
        Number.isInteger(first) &&
        first >= 1
      ) {
        const startLine = second && second >= 1 ? Math.min(first, second) : first
        const endLine = second && second >= 1 && second !== first ? Math.max(first, second) : undefined
        const lineRange: ResourceLineRange = {
          startLine,
          ...(endLine ? { endLine } : {}),
          ...(col && col >= 1 ? { column: col } : {})
        }
        return {
          raw: trimmed,
          path: base,
          lineRange
        }
      }
    }
  }

  return { raw: trimmed, path: trimmed }
}

export function formatResourceLineLabel(range: ResourceLineRange): string {
  return range.endLine && range.endLine > range.startLine
    ? `L${range.startLine}–L${range.endLine}`
    : `L${range.startLine}`
}

export function imageMimeForPath(path: string): string | undefined {
  return IMAGE_MIME_BY_EXT[cleanExtOf(parseResourceRef(path).path)]
}

export function videoMimeForPath(path: string): string | undefined {
  return VIDEO_MIME_BY_EXT[cleanExtOf(parseResourceRef(path).path)]
}

export function audioMimeForPath(path: string): string | undefined {
  return AUDIO_MIME_BY_EXT[cleanExtOf(parseResourceRef(path).path)]
}

// Legacy inline images carry a file path inside a local HTTP endpoint.
// Only translate unambiguous absolute image references, never another URL.
export function localImageResourcePath(value: string): string | undefined {
  if (!value.startsWith('/api/local-image?')) return
  const params = new URLSearchParams(value.slice(value.indexOf('?') + 1))
  const paths = params.getAll('path')
  const path = paths[0]
  if (paths.length !== 1 || !path || !/^\/(?!\/)/.test(path) ||
      /[\\?#%\x00-\x1f]/.test(path) || path.split('/').includes('..') || !isImageResource(path)) return
  return path
}

export function isImageResource(path: string): boolean {
  return imageMimeForPath(path) !== undefined
}

export function isVideoResource(path: string): boolean {
  return videoMimeForPath(path) !== undefined
}

export function isAudioResource(path: string): boolean {
  return audioMimeForPath(path) !== undefined
}

export function isPdfResource(path: string): boolean {
  return cleanExtOf(parseResourceRef(path).path) === '.pdf'
}

export function isReadableResourceBasename(filePath: string): boolean {
  const basePath = parseResourceRef(filePath).path
  const base = cleanBaseOf(basePath)
  if (!base) return false
  if (READABLE_PLAIN_BASENAME_RE.test(base)) return true
  const ext = cleanExtOf(basePath)
  if (!ext) return false
  return Boolean(
    IMAGE_MIME_BY_EXT[ext] ||
      VIDEO_MIME_BY_EXT[ext] ||
      AUDIO_MIME_BY_EXT[ext] ||
      READABLE_TEXT_EXT_RE.test(ext) ||
      READABLE_DOWNLOAD_EXT_RE.test(ext)
  )
}

export function classifyResourcePath(
  filePath: string
): { readonly mime: string; readonly kind: ResourceMediaKind } | undefined {
  const basePath = parseResourceRef(filePath).path
  const ext = cleanExtOf(basePath)
  const base = cleanBaseOf(basePath)
  const img = IMAGE_MIME_BY_EXT[ext]
  if (img) return { mime: img, kind: 'image' }
  const vid = VIDEO_MIME_BY_EXT[ext]
  if (vid) return { mime: vid, kind: 'video' }
  const aud = AUDIO_MIME_BY_EXT[ext]
  if (aud) return { mime: aud, kind: 'audio' }
  if (ext === '.pdf') return { mime: PDF_MIME, kind: 'pdf' }
  if (READABLE_TEXT_EXT_RE.test(ext) || READABLE_PLAIN_BASENAME_RE.test(base)) {
    return { mime: 'text/plain', kind: 'text' }
  }
  if (READABLE_DOWNLOAD_EXT_RE.test(ext)) {
    return { mime: 'application/octet-stream', kind: 'binary' }
  }
  return undefined
}

/**
 * Validates a prefix-less project-relative path (e.g. `frontend/main.tsx`,
 * `server/bootstrap/internal/resources.ts`, `.github/workflows/ci.yml`).
 * Requires at least one `/` directory separator, rejects URLs/domains/whitespace,
 * and requires a known readable file extension or plain filename (`README`, etc.).
 */
export function isProjectRelativeResourcePath(candidate: string): boolean {
  const parsed = parseResourceRef(candidate)
  const clean = parsed.path.split(/[?#]/, 1)[0] ?? ''
  if (
    !clean ||
    /\s/.test(clean) ||
    clean.startsWith('/') ||
    clean.startsWith('./') ||
    clean.startsWith('../') ||
    clean.startsWith('~') ||
    clean.startsWith('#') ||
    clean.includes('\\') ||
    clean.includes('//') ||
    clean.endsWith('/') ||
    /^[a-z][\w+.-]*:/i.test(clean)
  ) {
    return false
  }
  const segments = clean.split('/')
  if (segments.length < 2) return false
  const first = segments[0]!
  if (!first.startsWith('.') && DOMAIN_LIKE_SEGMENT_RE.test(first)) {
    return false
  }
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !SAFE_RELATIVE_SEGMENT_RE.test(seg)) {
      return false
    }
  }
  return isReadableResourceBasename(clean)
}

export function matchInlineCodeResource(codeValue: string): ParsedResourceRef | null {
  if (!codeValue || /\n/.test(codeValue) || codeValue !== codeValue.trim()) return null
  if (isLoopbackUrl(codeValue)) {
    return { raw: codeValue, path: codeValue }
  }
  const parsed = parseResourceRef(codeValue)
  if (
    EXPLICIT_LOCAL_PREFIX_RE.test(parsed.path) &&
    !/^https?:/i.test(parsed.path) &&
    EXPLICIT_LOCAL_TAIL_RE.test(parsed.path)
  ) {
    return parsed
  }
  if (isProjectRelativeResourcePath(parsed.path)) {
    return parsed
  }
  return null
}

export function inlineDestination(input: string, start: number) {
  let depth = 0
  for (let i = start; i < Math.min(start + 4097, input.length); i++) {
    const c = input[i]
    if (c === '\n') break
    if (c === '(') depth++
    if (c !== ')' || depth-- > 0) continue
    const raw = input.slice(start, i).trim()
    const value = raw.replace(/\s+("[^"]*"|'[^']*')$/, '').replace(/^<([^<>]+)>$/, '$1')
    return { value, end: i }
  }
  return null
}

function trimBalancedTrailingPunctuation(token: string): string {
  let value = token.replace(/[.,;!]+$/, '')
  let balance = 0
  for (const c of value) balance += c === '(' ? 1 : c === ')' ? -1 : 0
  while (balance++ < 0 && value.endsWith(')')) value = value.slice(0, -1)
  return value
}

export function bareResource(input: string, index: number) {
  if (index && !/[\s<（(：]/.test(input[index - 1]!)) return null
  const firstChar = input[index] ?? ''
  if (!/[A-Za-z0-9._/]/i.test(firstChar)) return null
  const slice = input.slice(index, index + 4096)

  const explicitMatch =
    /^(?:https?:\/\/|file:\/\/\/|\.{1,2}\/|\/(?:Users|Volumes|home|tmp|private|var|mnt|opt|workspace|workspaces|srv|root|app|data|code|project|projects)\/)[^\s<>"'\x60，。；！？）]+/i.exec(
      slice
    )
  if (explicitMatch) {
    const value = trimBalancedTrailingPunctuation(explicitMatch[0])
    if (/^https?:\/\/.+/i.test(value)) return value
    const parsed = parseResourceRef(value)
    return EXPLICIT_LOCAL_TAIL_RE.test(parsed.path) ? value : null
  }

  const relMatch = /^[^\s<>"'\x60，。；！？）]+/.exec(slice)
  if (relMatch && relMatch[0].includes('/')) {
    const value = trimBalancedTrailingPunctuation(relMatch[0])
    const parsed = parseResourceRef(value)
    if (isProjectRelativeResourcePath(parsed.path)) {
      return value
    }
  }
  return null
}

export function bareMentionResource(input: string, index: number): ParsedResourceRef | null {
  if (input[index] !== '@') return null
  if (index && !/[\s<（(：]/.test(input[index - 1]!)) return null
  const slice = input.slice(index + 1, index + 4096)
  const tokenMatch = /^[^\s<>"'\x60，。；！？）]+/.exec(slice)
  if (!tokenMatch) return null
  const body = trimBalancedTrailingPunctuation(tokenMatch[0])
  if (!body) return null
  const parsed = parseResourceRef(body)
  const clean = parsed.path
  if (
    (EXPLICIT_LOCAL_PREFIX_RE.test(clean) && EXPLICIT_LOCAL_TAIL_RE.test(clean)) ||
    isProjectRelativeResourcePath(clean) ||
    (!clean.includes('/') &&
      !clean.includes(':') &&
      SAFE_RELATIVE_SEGMENT_RE.test(clean) &&
      isReadableResourceBasename(clean))
  ) {
    return {
      raw: '@' + body,
      path: clean,
      ...(parsed.lineRange ? { lineRange: parsed.lineRange } : {})
    }
  }
  return null
}

export type PromptTextSegment =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'external-link'; readonly href: string; readonly label: string }
  | {
      readonly type: 'resource'
      readonly raw: string
      readonly label: string
      readonly path: string
      readonly lineRange?: ResourceLineRange
      readonly code?: boolean
    }

export function tokenizePromptResources(text: string): readonly PromptTextSegment[] {
  const segments: PromptTextSegment[] = []
  let cursor = 0
  let i = 0

  const flushText = (end: number) => {
    if (end > cursor) {
      const piece = text.slice(cursor, end)
      const prev = segments[segments.length - 1]
      if (prev && prev.type === 'text') {
        segments[segments.length - 1] = { type: 'text', value: prev.value + piece }
      } else {
        segments.push({ type: 'text', value: piece })
      }
    }
  }

  while (i < text.length) {
    // 1. Inline backtick code
    if (text[i] === '`') {
      let tickLen = 1
      while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen++
      const fence = '`'.repeat(tickLen)
      const closeIdx = text.indexOf(fence, i + tickLen)
      if (closeIdx !== -1 && !text.slice(i + tickLen, closeIdx).includes('\n')) {
        const inner = text.slice(i + tickLen, closeIdx).trim()
        const withoutAt = inner.startsWith('@') ? inner.slice(1) : inner
        const matched =
          matchInlineCodeResource(inner) ??
          (inner.startsWith('@') ? bareMentionResource('@' + withoutAt, 0) : null)
        if (matched) {
          flushText(i)
          segments.push({
            type: 'resource',
            raw: text.slice(i, closeIdx + tickLen),
            label: inner,
            path: matched.path,
            ...(matched.lineRange ? { lineRange: matched.lineRange } : {}),
            code: true
          })
          i = closeIdx + tickLen
          cursor = i
          continue
        }
        i = closeIdx + tickLen
        continue
      }
    }

    // 2. Explicit Markdown link [label](dest)
    if (text[i] === '[') {
      const closeBracket = text.indexOf(']', i + 1)
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const dest = inlineDestination(text, closeBracket + 2)
        if (dest) {
          const label = text.slice(i + 1, closeBracket)
          const href = dest.value
          if (label) {
            if (/^https?:\/\//i.test(href) && !isLoopbackUrl(href)) {
              flushText(i)
              segments.push({ type: 'external-link', href, label })
              i = dest.end + 1
              cursor = i
              continue
            }
            const parsed = parseResourceRef(href)
            if (
              isLoopbackUrl(href) ||
              /^file:\/\/\//i.test(parsed.path) ||
              (parsed.path.startsWith('/') && !parsed.path.startsWith('//')) ||
              parsed.path.startsWith('./') ||
              parsed.path.startsWith('../') ||
              isProjectRelativeResourcePath(parsed.path) ||
              (!parsed.path.includes('/') && !parsed.path.includes(':') && isReadableResourceBasename(parsed.path))
            ) {
              flushText(i)
              segments.push({
                type: 'resource',
                raw: text.slice(i, dest.end + 1),
                label,
                path: parsed.path,
                ...(parsed.lineRange ? { lineRange: parsed.lineRange } : {})
              })
              i = dest.end + 1
              cursor = i
              continue
            }
          }
        }
      }
    }

    // 3. @file mention
    const mention = bareMentionResource(text, i)
    if (mention) {
      flushText(i)
      segments.push({
        type: 'resource',
        raw: mention.raw,
        label: mention.raw,
        path: mention.path,
        ...(mention.lineRange ? { lineRange: mention.lineRange } : {})
      })
      i += mention.raw.length
      cursor = i
      continue
    }

    // 4. Bare URL or local/project path
    const bare = bareResource(text, i)
    if (bare) {
      flushText(i)
      if (/^https?:\/\//i.test(bare) && !isLoopbackUrl(bare)) {
        segments.push({ type: 'external-link', href: bare, label: bare })
      } else {
        const parsed = parseResourceRef(bare)
        segments.push({
          type: 'resource',
          raw: bare,
          label: bare,
          path: parsed.path,
          ...(parsed.lineRange ? { lineRange: parsed.lineRange } : {})
        })
      }
      i += bare.length
      cursor = i
      continue
    }

    i += 1
  }

  flushText(text.length)
  return segments
}

const FILE_READ_TOOL_RE = /^(?:read|read_?file|fs\.read|view_file|view_file_outline|view_code_item)$/
const FILE_WRITE_TOOL_RE =
  /^(?:write|write_?file|edit|multi_?edit|edit_?file|replace|replace_in_file|patch|apply_patch|file_change|notebook_edit)$/

const TOOL_PATH_KEYS = [
  'path',
  'Path',
  'file_path',
  'filePath',
  'target_file',
  'targetFile',
  'TargetFile',
  'target',
  'filename',
  'notebook_path'
] as const

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function pickRecordString(record: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return undefined
}

function pickRecordLineNumber(record: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'number' && Number.isInteger(val) && val >= 1) return val
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
      const parsed = Number.parseInt(val.trim(), 10)
      if (parsed >= 1) return parsed
    }
  }
  return undefined
}

export interface ToolCallFileTarget {
  readonly path: string
  readonly cwd?: string
  readonly lineRange?: ResourceLineRange
}

export function extractPrimaryToolCallFile(
  toolName: string,
  toolKind: string | undefined,
  input: unknown
): ToolCallFileTarget | null {
  const record = asPlainRecord(input)
  const rawName = toolName.trim()
  const unknown = !rawName || /^(?:unknown|undefined|null)$/i.test(rawName)
  const identifier = (toolKind ?? rawName).trim().toLowerCase().replace(/^mcp__[a-z0-9_-]+__/, '')
  const fileTitle = !unknown ? /^File\s+(.+)$/i.exec(rawName)?.[1]?.trim() : undefined
  const isFileTool =
    Boolean(fileTitle) || FILE_READ_TOOL_RE.test(identifier) || FILE_WRITE_TOOL_RE.test(identifier)
  if (!isFileTool) return null

  const rawPath = pickRecordString(record, TOOL_PATH_KEYS) ?? fileTitle
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\n')) return null
  const parsed = parseResourceRef(rawPath)
  if (!parsed.path || /^https?:\/\//i.test(parsed.path)) return null

  const explicitStart = pickRecordLineNumber(record, ['StartLine', 'startLine', 'start_line', 'line'])
  const explicitEnd = pickRecordLineNumber(record, ['EndLine', 'endLine', 'end_line'])
  const lineRange: ResourceLineRange | undefined =
    parsed.lineRange ??
    (explicitStart
      ? {
          startLine: explicitEnd ? Math.min(explicitStart, explicitEnd) : explicitStart,
          ...(explicitEnd && explicitEnd !== explicitStart
            ? { endLine: Math.max(explicitStart, explicitEnd) }
            : {})
        }
      : undefined)
  const cwd = pickRecordString(record, ['cwd', 'workdir'])
  return {
    path: parsed.path,
    ...(cwd ? { cwd } : {}),
    ...(lineRange ? { lineRange } : {})
  }
}

export function extractToolCallFilePaths(
  toolName: string,
  toolKind: string | undefined,
  input: unknown
): readonly string[] {
  const out = new Set<string>()
  const primary = extractPrimaryToolCallFile(toolName, toolKind, input)
  if (primary) out.add(primary.path)

  const record = asPlainRecord(input)
  if (record) {
    const rawName = toolName.trim()
    const identifier = (toolKind ?? rawName).trim().toLowerCase().replace(/^mcp__[a-z0-9_-]+__/, '')
    if (FILE_READ_TOOL_RE.test(identifier) || FILE_WRITE_TOOL_RE.test(identifier)) {
      for (const listKey of ['files', 'paths', 'changes']) {
        const arr = record[listKey]
        if (!Array.isArray(arr)) continue
        for (const item of arr) {
          if (typeof item === 'string' && item.trim()) {
            out.add(parseResourceRef(item).path)
          } else {
            const sub = asPlainRecord(item)
            const subPath = pickRecordString(sub, TOOL_PATH_KEYS)
            if (subPath) out.add(parseResourceRef(subPath).path)
          }
        }
      }
    }
  }
  return [...out]
}

export function canOpenResource(path: string) {
  const clean = parseResourceRef(path).path
  return /\.(?:glb|gltf|obj|fbx|stl|usdz|blend|png|jpe?g|webp|gif|avif|bmp|ico|pdf|mp[34]|webm|mov|m4[av]|wav|ogg|txt|log|md|markdown|csv|tsv|json|docx?|xlsx?|pptx?)$/i.test(
    clean
  )
}

export const BLOCKED_LOCAL_OPEN_EXT_RE =
  /\.(?:app|command|sh|bash|zsh|csh|fish|ksh|pkg|dmg|mpkg|workflow|scpt|applescript|action|terminal|tool|exe|bat|cmd|com|msi|msp|ps1|psm1|vbs|vbe|js|mjs|cjs|jse|wsf|wsh|jar|hta|scr|pif|lnk|reg|py|rb|pl|php|out|bin|run|elf|so|dylib|dll)$/i

export function isBlockedLocalOpenPath(filePath: string): boolean {
  const normalized = parseResourceRef(filePath).path.replace(/\\/g, '/')
  if (BLOCKED_LOCAL_OPEN_EXT_RE.test(normalized)) return true
  // Block paths pointing inside a macOS .app bundle
  if (/\.app(?:\/|$)/i.test(normalized)) return true
  return false
}

export interface SensitiveResourceOptions {
  readonly harborHome?: string
}

const SENSITIVE_DOT_SEGMENT_RE =
  /^\.(?:ssh|gnupg|aws|kube|docker|npmrc|netrc|git-credentials|pypirc|pgpass|my\.cnf|vault-token)$/i
const SENSITIVE_ENV_SEGMENT_RE = /^\.env(?:\.|$)/i
const SENSITIVE_GIT_INTERNAL_RE = /(?:^|\/)\.git\/(?:config|credentials|hooks)(?:\/|$)/i
const SENSITIVE_NAME_RE =
  /(^|[\/_.-])(?:credentials?|secrets?|private[-_]?key|tokens?|auth\.json|id_rsa|id_ed25519|id_ecdsa|id_dsa|mcp_config|devices\.db)([\/_.-]|$)/i
const SENSITIVE_KEYCHAIN_DIR_RE =
  /(?:^|\/)(?:Library\/Keychains|\.local\/share\/keyrings|AppData\/(?:Local|Roaming)\/Microsoft\/(?:Credentials|Protect|Vault))(?:\/|$)/i
const SENSITIVE_KEYCHAIN_EXT_RE = /\.(?:keychain|keychain-db)$/i
const HARBOR_SAFE_SUBPATH_RE =
  /^(?:bots|worktrees|data\/(?:chat-inputs|chat-attachments|conversation-assets))\/.+/i

function normalizePosixPathForCheck(rawPath: string): string {
  let clean = parseResourceRef(rawPath).path.replace(/\\/g, '/')
  if (/^file:\/\//i.test(clean)) {
    clean = clean.replace(/^file:\/\//i, '')
    if (/^localhost\//i.test(clean)) clean = clean.slice('localhost'.length)
  }
  clean = (clean.split(/[?#]/, 1)[0] ?? '').replace(/\/{2,}/g, '/')
  if (clean.length > 1) clean = clean.replace(/\/+$/, '')
  return clean
}

function isBlockedHarborInternalPath(normalizedPath: string, harborHome?: string): boolean {
  const checkSubpath = (sub: string): boolean => !HARBOR_SAFE_SUBPATH_RE.test(sub)

  if (harborHome && harborHome.trim()) {
    const cleanHome = normalizePosixPathForCheck(harborHome.trim())
    if (cleanHome && cleanHome !== '/') {
      const lowerPath = normalizedPath.toLowerCase()
      const lowerHome = cleanHome.toLowerCase()
      if (lowerPath === lowerHome) return true
      if (lowerPath.startsWith(`${lowerHome}/`)) {
        const sub = normalizedPath.slice(cleanHome.length + 1)
        if (checkSubpath(sub)) return true
      }
    }
  }

  const dotHarborMatch = /(?:^|\/)\.harbor(?:\/(.*))?$/i.exec(normalizedPath)
  if (dotHarborMatch) {
    const sub = dotHarborMatch[1] ?? ''
    if (!sub || checkSubpath(sub)) return true
  }

  return false
}

export function isSensitiveResourcePath(
  filePath: string,
  options?: SensitiveResourceOptions
): boolean {
  const normalized = normalizePosixPathForCheck(filePath)
  if (!normalized) return false
  if (isBlockedHarborInternalPath(normalized, options?.harborHome)) return true
  if (SENSITIVE_KEYCHAIN_DIR_RE.test(normalized)) return true
  if (SENSITIVE_KEYCHAIN_EXT_RE.test(normalized)) return true
  if (SENSITIVE_GIT_INTERNAL_RE.test(normalized)) return true
  if (SENSITIVE_NAME_RE.test(normalized)) return true
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (!segment) continue
    if (SENSITIVE_DOT_SEGMENT_RE.test(segment) || SENSITIVE_ENV_SEGMENT_RE.test(segment)) {
      return true
    }
  }
  return false
}
