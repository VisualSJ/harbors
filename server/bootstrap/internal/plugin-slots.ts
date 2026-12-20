import type { IAgentRegistry, SecurityAuditPort } from '@harbor/contracts'
import {
  createBotService, createTaskRepository, createTaskService, type BotServiceOptions
} from '@harbor/core'
import { createReleaseManager, type Prepare } from '../../plugin-runtime/index.js'

function checkService(original: object, candidate: Record<string, unknown>) {
  for (const name of Object.keys(original)) {
    if (typeof candidate[name] !== 'function') throw Error('Missing service method: ' + name)
  }
}

export function createPluginSlots(config: string, db: string,
  botOptions: BotServiceOptions, registry: IAgentRegistry,
  options?: { readonly securityAudit?: SecurityAuditPort }): {
    tasks: ReturnType<typeof createTaskService>
    bots: ReturnType<typeof createBotService>
    releases: ReturnType<typeof createReleaseManager>
  } {
  const defaults = new Map(registry.listKinds().map(kind => [kind, registry.getAdapter(kind)!]))
  const tasks = createTaskService(db)
  const bots = createBotService(botOptions)
  const prepare: Prepare = async (id, code) => {
    const mod = code ? await import('data:text/javascript;base64,' +
      Buffer.from(code).toString('base64')) : undefined
    if (id === 'task') {
      const factory: typeof createTaskRepository = mod ? mod.createTaskRepository : createTaskRepository
      if (typeof factory !== 'function') throw Error('Missing task repository')
      tasks.handoff()
      const next = createTaskService(db, factory)
      try {
        checkService(tasks, next)
        if (next.list().length !== tasks.list().length) throw Error('Task handoff mismatch')
      } catch (error) { next?.close?.(); throw error }
      const close = tasks.close
      return { activate() { Object.assign(tasks, next); close() }, discard: next.close }
    }
    if (id === 'bot') {
      const factory: typeof createBotService = mod ? mod.createBotService : createBotService
      const next = factory(botOptions)
      checkService(bots, { ...next })
      return { activate() { Object.assign(bots, next) } }
    }
    if (id === 'chat') throw Error('Chat uses the host session runtime')
    const factory = { codex: 'createCodexAdapter', claude: 'createClaudeAdapter',
      antigravity: 'createAntigravityAdapter', acp: 'createAcpAdapter' }[id]
    const adapter = mod ? mod[factory]() : defaults.get(id)
    if (adapter?.kind !== id || adapter.manifest?.kind !== id || typeof adapter.spawnStructured !== 'function')
      throw Error('Invalid adapter')
    return { activate() { registry.register(adapter) } }
  }
  return {
    tasks,
    bots,
    releases: createReleaseManager(config, prepare, { securityAudit: options?.securityAudit })
  }
}
