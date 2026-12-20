export type ApprovalRiskLevel = 'low' | 'medium' | 'high' | 'unknown'

const LOW_RISK_ACTIONS: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'view',
  'view_file',
  'list',
  'list_dir',
  'list_files',
  'glob',
  'grep',
  'search',
  'find',
  'stat',
  'diff',
  'status',
  'log',
  'get_info',
  'inspect'
])

const MEDIUM_RISK_ACTIONS: ReadonlySet<string> = new Set([
  'edit',
  'edit_file',
  'write_file',
  'replace',
  'patch',
  'create_file',
  'str_replace',
  'apply_patch',
  'update_file',
  'format'
])

const HIGH_RISK_ACTION_RE =
  /(bash|shell|exec|command|cmd|terminal|pty|spawn|subprocess|run_command|delete|remove|unlink|rmdir|rm\b|truncate|install|uninstall|network|http|fetch|curl|wget|ssh|scp|push|deploy|chmod|chown|sudo|privilege|permission|bypass|env|secret|credential|token|plugin|eval|script)/i

const HIGH_RISK_TEXT_RE =
  /(\brm\s+(-[a-z]*[rf]|\/)|rmdir|unlink|truncate|git\s+(clean|reset\s+--hard|push)|drop\s+(table|database)|chmod|chown|sudo\b|\bsu\b|setuid|curl\b|wget\b|ssh\b|scp\b|nc\b|netcat|npm\s+(install|publish|exec)|pnpm\s+(add|install|dlx)|yarn\s+add|pip3?\s+install|brew\s+install|apt(-get)?\s+install|cargo\s+install|eval\b|exec\b|spawn\b|bypass|disable\s+security|override\s+safety)/i

const SENSITIVE_PATH_RE =
  /((^|[/\\])\.\.([/\\]|$)|^~([/\\]|$)|(^|[/\\])\.(ssh|gnupg|aws|harbor|env)(\b|[/\\]|$)|^\/(etc|root|var|usr|bin|sbin|System|Library)(\/|$)|id_rsa|id_ed25519|secrets\.json|devices\.db|credentials?(\.|$)|\.pem$|\.key$)/i

const ABSOLUTE_PATH_RE = /(^|[\s"'=])(\/[A-Za-z0-9_.\-/]+|[A-Za-z]:\\[^\s"']+)/g

function hasDetailContent(detail: unknown): boolean {
  if (detail === undefined || detail === null) return false
  if (typeof detail === 'string') return detail.trim().length > 0
  if (Array.isArray(detail)) return detail.length > 0
  if (typeof detail === 'object') {
    const entries = Object.entries(detail as Record<string, unknown>)
    return entries.some(([, v]) => v !== undefined && v !== null && v !== '')
  }
  return true
}

function serializeDetail(detail: unknown): string {
  if (typeof detail === 'string') return detail
  try {
    return JSON.stringify(detail)
  } catch {
    return ''
  }
}

function extractPathsFromDetail(detail: unknown): string[] {
  const paths: string[] = []
  const visit = (value: unknown, key?: string) => {
    if (typeof value === 'string') {
      const k = key?.toLowerCase() ?? ''
      if (
        k.includes('path') ||
        k.includes('file') ||
        k.includes('dir') ||
        k.includes('cwd') ||
        k.includes('target') ||
        k.includes('source') ||
        k.includes('dest')
      ) {
        paths.push(value)
      }
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key)
      return
    }
    if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        visit(v, k)
      }
    }
  }
  visit(detail)
  return paths
}

function normalizeActionKey(action: unknown): string {
  if (typeof action !== 'string') return ''
  return action.trim().toLowerCase().replace(/[\s.-]+/g, '_')
}

function isPathOutsideWorkspace(rawPath: string, workspaceRoot?: string): boolean {
  const p = rawPath.trim()
  if (!p) return false
  if (SENSITIVE_PATH_RE.test(p)) return true
  if (p.startsWith('/') || /^[A-Za-z]:\\/.test(p)) {
    if (!workspaceRoot) {
      // Without a known workspace root, treat absolute paths conservatively as high risk.
      return true
    }
    const root = workspaceRoot.replace(/\/+$/, '')
    if (!root) return true
    return p !== root && !p.startsWith(`${root}/`)
  }
  return false
}

/**
 * Conservative server-side risk classifier for `approval.requested` events.
 * Only explicitly allowlisted read-only/scoped-edit actions with safe, present
 * `detail` evaluate to `low`/`medium`. Commands, deletions, installs, network,
 * permission changes, workspace escapes, missing `detail`, and unknown actions
 * always evaluate to `high` or `unknown`.
 */
export function classifyApprovalRisk(input: {
  readonly action?: unknown
  readonly title?: unknown
  readonly detail?: unknown
  readonly workspaceRoot?: string
}): ApprovalRiskLevel {
  const actionKey = normalizeActionKey(input.action)
  const titleText = typeof input.title === 'string' ? input.title : ''
  const hasDetail = hasDetailContent(input.detail)
  const detailText = hasDetail ? serializeDetail(input.detail) : ''
  const combinedText = `${actionKey} ${titleText} ${detailText}`

  // Any explicit high-risk action or dangerous content is immediately classified as high.
  if (actionKey && HIGH_RISK_ACTION_RE.test(actionKey)) {
    return 'high'
  }
  if (HIGH_RISK_TEXT_RE.test(titleText) || HIGH_RISK_TEXT_RE.test(detailText)) {
    return 'high'
  }

  // Missing or empty detail cannot be trusted as low/medium risk.
  if (!hasDetail) {
    return 'unknown'
  }

  // Check explicit path fields in detail for traversal, sensitive files, or workspace escape.
  const paths = extractPathsFromDetail(input.detail)
  for (const p of paths) {
    if (isPathOutsideWorkspace(p, input.workspaceRoot)) {
      return 'high'
    }
  }

  // Scan serialized text for sensitive path references or unapproved absolute paths.
  if (SENSITIVE_PATH_RE.test(combinedText)) {
    return 'high'
  }
  if (input.workspaceRoot) {
    const root = input.workspaceRoot.replace(/\/+$/, '')
    ABSOLUTE_PATH_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = ABSOLUTE_PATH_RE.exec(detailText)) !== null) {
      const candidate = match[2]
      if (candidate && candidate.startsWith('/') && root && candidate !== root && !candidate.startsWith(`${root}/`)) {
        return 'high'
      }
    }
  }

  if (LOW_RISK_ACTIONS.has(actionKey)) {
    return 'low'
  }
  if (MEDIUM_RISK_ACTIONS.has(actionKey)) {
    return 'medium'
  }

  return 'unknown'
}

export function isHighOrUnknownApprovalRisk(level?: ApprovalRiskLevel | string | null): boolean {
  return level !== 'low' && level !== 'medium'
}
