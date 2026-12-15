import { panelIds, restoreLayout, type Layout } from './layout.js'

export interface PanelRef {
  readonly id: string
  readonly panelId: string
  readonly workspaceId: string
  readonly sessionId?: string
}

const VERSION = 1
const BOOT_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// sessionStorage scopes the layout to a browser tab. Only a successful HELLO
// supplies an identity. Never derive a key from a URL, bearer token or path.
export function layoutStorageKey(connection: {
  readonly state: string
  readonly serverInfo: unknown
}): string | null {
  const { state, serverInfo } = connection
  if (state !== 'connected' || !isRecord(serverInfo) || serverInfo.authenticated !== true) return null
  const { bootId } = serverInfo
  return typeof bootId === 'string' && BOOT_ID.test(bootId) ? 'harbor.layout.' + bootId : null
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && value.trim().length > 0
}

// Allow-list the persisted fields in both directions. Live instances may also
// contain the owner, labels, resolved session details and other private state.
function readRef(value: unknown): PanelRef | null {
  if (!isRecord(value)) return null
  const { id, panelId, workspaceId, sessionId } = value
  if (!isId(id) || !isId(panelId) || !isId(workspaceId)) return null
  if (sessionId === undefined) return { id, panelId, workspaceId }
  return isId(sessionId) ? { id, panelId, workspaceId, sessionId } : null
}

function snapshot(
  rawLayout: unknown,
  rawInstances: readonly unknown[],
  accepts: (ref: PanelRef) => boolean,
  isPty?: (ref: PanelRef) => boolean
) {
  const byId = new Map<string, PanelRef>()
  for (const value of rawInstances) {
    const ref = readRef(value)
    if (ref && !byId.has(ref.id) && accepts(ref)) byId.set(ref.id, ref)
  }
  const layout = restoreLayout(rawLayout, new Set(byId.keys()))
  const instances: PanelRef[] = []
  const seen = new Set<string>()
  const ids = panelIds(layout)
  for (const id of ids) {
    const ref = byId.get(id)!
    // A session may also have read-only views. Only validated PTY definitions
    // share a writer, regardless of the panel ID stored in the cache.
    const resource = ref.sessionId && isPty?.(ref)
      ? 'pty:' + ref.sessionId : JSON.stringify([ref.panelId, ref.workspaceId, ref.sessionId])
    if (seen.has(resource)) continue
    seen.add(resource)
    instances.push(ref)
  }
  return {
    layout: ids.length === instances.length ? layout : restoreLayout(layout, new Set(instances.map(ref => ref.id))),
    instances
  }
}

export function saveLayout(key: string, layout: Layout, instances: readonly PanelRef[]): void {
  try {
    const data = snapshot(layout, instances, () => true)
    window.sessionStorage.setItem(key, JSON.stringify({ version: VERSION, ...data }))
  } catch {
    // A blocked or full storage area must not interfere with the live workbench.
  }
}

export function loadLayout(
  key: string,
  accepts: (ref: PanelRef) => boolean,
  isPty: (ref: PanelRef) => boolean
): { layout: Layout; instances: PanelRef[] } | null {
  try {
    const raw = window.sessionStorage.getItem(key)
    if (!raw) return null
    const data: unknown = JSON.parse(raw)
    if (!isRecord(data) || data.version !== VERSION || !isRecord(data.layout) || !Array.isArray(data.instances)) {
      return null
    }
    return snapshot(data.layout, data.instances, accepts, isPty)
  } catch {
    return null
  }
}

// Hidden tabs outlive daemon boots. Store only host-qualified session IDs for this origin.
const hiddenKey = 'harbor.workbench.hiddenSessions'

export function loadHiddenSessions(): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(hiddenKey) ?? '[]')
    if (Array.isArray(ids)) return new Set(ids.filter(isId))
  } catch { /* Storage may be unavailable. */ }
  return new Set()
}

export function saveHiddenSessions(ids: Set<string>) {
  try {
    localStorage.setItem(hiddenKey, JSON.stringify([...ids]))
  } catch { /* Keep visibility in memory when storage is unavailable. */ }
}
