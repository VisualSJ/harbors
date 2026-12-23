// Return the original spelling. Decode local paths only at the read boundary.
export function inlineDestination(input: string, start: number) {
  let depth = 0
  for (let i = start; i < Math.min(start + 4097, input.length); i++) {
    const c = input[i]
    if (c === '\n') break
    if (c === '(') depth++
    if (c !== ')' || depth-- > 0) continue
    const raw = input.slice(start,i).trim()
    const value = raw.replace(/\s+("[^"]*"|'[^']*')$/, '').replace(/^<([^<>]+)>$/, '$1')
    return { value, end: i }
  }
  return null
}

export function bareResource(input: string, index: number) {
  if (index && !/[\s<（(：]/.test(input[index-1]!)) return null
  if (!/[hf/.]/i.test(input[index] ?? '')) return null
  const match = /^(?:https?:\/\/|file:\/\/\/|\.{1,2}\/|\/(?:Users|Volumes|home|tmp|private|var|mnt|opt)\/)[^\s<>"'\x60，。；！？）]+/i.exec(input.slice(index,index+4096))
  if (!match) return null
  let value = match[0].replace(/[.,;!]+$/, '')
  let balance = 0
  for (const c of value) balance += c === '(' ? 1 : c === ')' ? -1 : 0
  while (balance++ < 0 && value.endsWith(')')) value = value.slice(0,-1)
  return /^https?:\/\/.+/i.test(value) || /(?:\.\w{1,10}|\/(?:README|LICENSE|Dockerfile|Makefile))(?:[?#].*)?$/i.test(value) ? value : null
}

export const VIDEO_MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4'
})

export type ResourceMediaKind = 'image' | 'video' | 'text' | 'binary'

export type ResourceErrorCode =
  | 'UNAUTHORIZED_ROOT'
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

export function videoMimeForPath(path: string): string | undefined {
  const clean = path.split(/[?#]/, 1)[0] ?? ''
  const dot = clean.lastIndexOf('.')
  if (dot < 0) return undefined
  return VIDEO_MIME_BY_EXT[clean.slice(dot).toLowerCase()]
}

export function isVideoResource(path: string): boolean {
  return videoMimeForPath(path) !== undefined
}

export function canOpenResource(path: string) {
  return /\.(?:glb|gltf|obj|fbx|stl|usdz|blend|png|jpe?g|webp|gif|avif|bmp|ico|pdf|mp[34]|webm|mov|m4[av]|wav|ogg|txt|md|markdown|csv|tsv|json|docx?|xlsx?|pptx?)$/i.test(path)
}

export const BLOCKED_LOCAL_OPEN_EXT_RE =
  /\.(?:app|command|sh|bash|zsh|csh|fish|ksh|pkg|dmg|mpkg|workflow|scpt|applescript|action|terminal|tool|exe|bat|cmd|com|msi|msp|ps1|psm1|vbs|vbe|js|mjs|cjs|jse|wsf|wsh|jar|hta|scr|pif|lnk|reg|py|rb|pl|php|out|bin|run|elf|so|dylib|dll)$/i

export function isBlockedLocalOpenPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  if (BLOCKED_LOCAL_OPEN_EXT_RE.test(normalized)) return true
  // Block paths pointing inside a macOS .app bundle
  if (/\.app(?:\/|$)/i.test(normalized)) return true
  return false
}

const SENSITIVE_DOT_SEGMENT_RE =
  /^\.(?:ssh|gnupg|aws|kube|docker|npmrc|netrc|git-credentials|pypirc|pgpass|my\.cnf|vault-token)$/i
const SENSITIVE_ENV_SEGMENT_RE = /^\.env(?:\.|$)/i
const SENSITIVE_GIT_INTERNAL_RE = /(?:^|\/)\.git\/(?:config|credentials|hooks)(?:\/|$)/i
const SENSITIVE_NAME_RE =
  /(^|[\/_.-])(?:credentials?|secrets?|private[-_]?key|tokens?|auth\.json|id_rsa|id_ed25519|id_ecdsa|mcp_config)([\/_.-]|$)/i

export function isSensitiveResourcePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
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
