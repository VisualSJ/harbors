import { spawn } from 'node:child_process'
import { createHarborError, err, type IAgentRegistry } from '@harbor/contracts'
import {
  createBotService, createTaskRepository, createTaskService, getGitDiff, type BotServiceOptions, type TaskExecutor
} from '@harbor/core'
import { createReleaseManager, type Prepare } from '../../plugin-runtime/index.js'

// One short-lived process per Diff read. In-flight requests finish with their
// original code even if another generation is activated in the meantime.
function diffProcess(code: string, directory?: string): Promise<Awaited<ReturnType<typeof getGitDiff>>> {
  return new Promise((resolve, reject) => {
    const runner = `
      process.once('message', async ({ code, directory }) => {
        const mod = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
        if (typeof mod.getGitDiff !== 'function') throw Error('Missing getGitDiff')
        process.send(directory ? await mod.getGitDiff(directory) : {ok:true, value:[]}, () => process.exit())
      })
    `
    const proc = spawn(process.execPath, ['--input-type=module', '-e', runner], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout: 30000, killSignal: 'SIGKILL'
    })
    proc.once('error', reject)
    proc.once('exit', () => reject(Error('Diff plugin exited without a result')))
    proc.once('message', result => resolve(result as Awaited<ReturnType<typeof getGitDiff>>))
    proc.send({ code, directory })
  })
}

function checkService(original: object, candidate: Record<string, unknown>) {
  for (const name of Object.keys(original)) {
    if (typeof candidate[name] !== 'function') throw Error('Missing service method: ' + name)
  }
}

export function createPluginSlots(config: string, db: string, executor: TaskExecutor,
  botOptions: BotServiceOptions, registry: IAgentRegistry): {
    tasks: ReturnType<typeof createTaskService>
    bots: ReturnType<typeof createBotService>
    readDiff: typeof getGitDiff
    releases: ReturnType<typeof createReleaseManager>
  } {
  const defaults = new Map(registry.listKinds().map(kind => [kind, registry.getAdapter(kind)!]))
  const tasks = createTaskService(db, executor)
  const bots = createBotService(botOptions)
  let diff = getGitDiff
  const prepare: Prepare = async (id, code) => {
    if (id === 'diff') {
      if (code) await diffProcess(code)
      const read: typeof getGitDiff = code ? path => diffProcess(code, path).catch(() =>
        err(createHarborError('INTERNAL', 'Diff plugin unavailable'))) : getGitDiff
      return { activate() { diff = read } }
    }
    const mod = code ? await import('data:text/javascript;base64,' +
      Buffer.from(code).toString('base64')) : undefined
    if (id === 'task') {
      const factory: typeof createTaskRepository = mod ? mod.createTaskRepository : createTaskRepository
      if (typeof factory !== 'function') throw Error('Missing task repository')
      const state = tasks.handoff()
      const next = createTaskService(db, executor, state, factory)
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
  return { tasks, bots, readDiff: (path: string) => diff(path), releases: createReleaseManager(config, prepare) }
}
