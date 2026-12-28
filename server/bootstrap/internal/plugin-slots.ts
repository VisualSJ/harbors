import {
  pluginIds,
  type IAgentRegistry,
  type PluginStatus,
  type SecurityAuditPort
} from '@harbor/contracts'
import {
  createBotService,
  createTaskService,
  type BotServiceOptions
} from '@harbor/core'

export function createPluginSlots(
  _config: string,
  db: string,
  botOptions: BotServiceOptions,
  _registry?: IAgentRegistry,
  _options?: { readonly securityAudit?: SecurityAuditPort }
): {
  tasks: ReturnType<typeof createTaskService>
  bots: ReturnType<typeof createBotService>
  releases: {
    restore(): Promise<void>
    request(params: Record<string, unknown>): Promise<PluginStatus[]>
    close(): void
  }
} {
  let tasks: ReturnType<typeof createTaskService> | undefined
  const bots = createBotService(botOptions)
  const list = (): PluginStatus[] =>
    pluginIds.map((id) => ({ id, revision: 'builtin', rollback: false }))

  return {
    get tasks() { return tasks ??= createTaskService(db) },
    bots,
    releases: {
      async restore() {},
      async request(params: Record<string, unknown>) {
        if (params.action === 'status') return list()
        throw Error(
          'Dynamic code patch plugins-v1 has been retired; only built-in task/bot status and setEnabled are supported'
        )
      },
      close() { tasks?.close() }
    }
  }
}
