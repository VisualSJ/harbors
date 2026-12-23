export type WorkbenchRoute =
  | { readonly kind: 'plugin'; readonly pluginId: string; readonly view?: string }
  | { readonly kind: 'bot'; readonly botId: string; readonly sessionId?: string }
  | { readonly kind: 'project'; readonly workspaceId: string; readonly sessionId?: string }

function decodeSegment(raw: string | undefined): string | null {
  if (!raw) return null
  try {
    const decoded = decodeURIComponent(raw)
    return decoded.length > 0 && decoded.length <= 256 ? decoded : null
  } catch {
    return null
  }
}

export function formatRouteHash(route: WorkbenchRoute | null | undefined): string {
  if (!route) return ''
  if (route.kind === 'plugin') {
    const base = `#/plugin/${encodeURIComponent(route.pluginId)}`
    return route.view ? base + '/view/' + encodeURIComponent(route.view) : base
  }
  if (route.kind === 'bot') {
    const base = `#/bot/${encodeURIComponent(route.botId)}`
    return route.sessionId ? `${base}/session/${encodeURIComponent(route.sessionId)}` : base
  }
  const base = `#/project/${encodeURIComponent(route.workspaceId)}`
  return route.sessionId ? `${base}/session/${encodeURIComponent(route.sessionId)}` : base
}

export function parseRouteHash(rawHash: string): WorkbenchRoute | null {
  const trimmed = rawHash.trim()
  if (!trimmed.startsWith('#/')) return null
  const parts = trimmed.slice(2).split('/')
  if (parts[0] === 'plugin' && (parts.length === 2 || (parts.length === 4 && parts[2] === 'view'))) {
    const pluginId = decodeSegment(parts[1])
    if (parts.length === 4) {
      const view = decodeSegment(parts[3])
      return pluginId && view ? { kind: 'plugin', pluginId, view } : null
    }
    return pluginId ? { kind: 'plugin', pluginId } : null
  }
  if (parts[0] === 'bot' && (parts.length === 2 || (parts.length === 4 && parts[2] === 'session'))) {
    const botId = decodeSegment(parts[1])
    if (!botId) return null
    if (parts.length === 2) return { kind: 'bot', botId }
    const sessionId = decodeSegment(parts[3])
    return sessionId ? { kind: 'bot', botId, sessionId } : null
  }
  if (parts[0] === 'project' && (parts.length === 2 || (parts.length === 4 && parts[2] === 'session'))) {
    const workspaceId = decodeSegment(parts[1])
    if (!workspaceId) return null
    if (parts.length === 2) return { kind: 'project', workspaceId }
    const sessionId = decodeSegment(parts[3])
    return sessionId ? { kind: 'project', workspaceId, sessionId } : null
  }
  return null
}

export function buildDocumentTitle(options: {
  readonly pendingCount: number
  readonly title?: string | null
  readonly locale: 'zh' | 'en'
}): string {
  const cleanTitle = options.title?.trim()
  const base = cleanTitle ? `${cleanTitle} · Harbors` : 'Harbors'
  if (options.pendingCount > 0) {
    return options.locale === 'zh'
      ? `(${options.pendingCount} 待处理) ${base}`
      : `(${options.pendingCount} pending) ${base}`
  }
  return base
}
