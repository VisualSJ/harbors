export interface RunDefaults {
  targetBranch?: string
  agent?: string
  modelAgent?: string
  model?: string
  effort?: string
}
export type DefaultScope = 'global' | 'workspace' | 'bot' | 'worker'
export interface DefaultsTarget { scope: DefaultScope; id: string }
export interface DefaultsRow extends DefaultsTarget { version: number; values: RunDefaults }
export interface DefaultsStore {
  list(): DefaultsRow[]
  save(row: DefaultsRow): boolean
}
export interface DefaultsContext {
  workspaceId?: string
  botId?: string | null
  createdByBotId?: string | null
  botAgent?: string
  selected?: string
}

// An explicit launcher selection wins. Model names never cross adapter boundaries.
export function resolveDefaults(rows: readonly DefaultsRow[], context: DefaultsContext) {
  const layers: DefaultsTarget[] = [{ scope: 'global', id: '' }]
  if (context.botId) layers.push({ scope: 'bot', id: context.botId })
  else {
    if (context.workspaceId) layers.push({ scope: 'workspace', id: context.workspaceId })
    if (context.createdByBotId) layers.push({ scope: 'worker', id: context.createdByBotId })
  }
  let agent: string | undefined
  let agentSource: DefaultScope | 'identity' | 'session' | undefined
  const stack = layers.map(({ scope, id }) => rows.find(row => row.scope === scope && row.id === id))
  for (const layer of stack) {
    if (layer?.values.agent) {
      agent = layer.values.agent
      agentSource = layer.scope
    }
  }
  if (context.botAgent && agentSource !== 'bot') {
    agent = context.botAgent
    agentSource = 'identity'
  }
  if (context.selected) {
    agent = context.selected
    agentSource = 'session'
  }
  const profile = stack.reverse().find(row => agent && row?.values.modelAgent === agent && row.values.model)
  return { agent, agentSource, model: profile?.values.model, effort: profile?.values.effort, modelSource: profile?.scope }
}
