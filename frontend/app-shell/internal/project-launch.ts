import type { AgentCatalogEntry, SessionRecord } from '@harbor/contracts'

const key = (workspace: string) => 'harbor.projectLaunchDefaults.' + workspace

export function rememberProjectLaunch(session: SessionRecord) {
  if (!session.agentKind || session.botId || session.createdByBotId || session.delegatedFrom || session.sideOfSessionId) return
  try {
    localStorage.setItem(key(session.workspaceId), JSON.stringify({
      agent: session.agentKind, model: session.launch?.model, effort: session.launch?.effort, speed: session.launch?.speed
    }))
  } catch { /* Browser storage is optional. */ }
}

export function lastProjectLaunch(workspace: string, catalog: readonly AgentCatalogEntry[]): {
  agent: string; model?: string; effort?: string; speed?: string
} | undefined {
  try {
    const item = JSON.parse(localStorage.getItem(key(workspace)) ?? 'null')
    if (!item || !catalog.some(entry => entry.kind === item.agent && entry.installed && entry.supportsStructured)) return
    const valid = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(v)
    return {
      agent: item.agent,
      ...(valid(item.model) ? { model: item.model } : {}),
      ...(valid(item.speed) ? { speed: item.speed } : {}),
      ...(valid(item.effort) ? { effort: item.effort } : {})
    }
  } catch { return undefined }
}
