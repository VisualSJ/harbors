import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, vi, type Mock, type MockInstance } from 'vitest'
import { type IAgentRegistry, type SessionRecord } from '@harbor/contracts'
import { createEventBus, createSqliteStorage, createWorkerService, type BotServiceOptions, type IAgentSupervisor } from '@harbor/core'
import { createBusinessPlugins, type TaskBotLauncher } from '../../../../server/bootstrap/internal/business-plugins.js'
import { createPluginSlots } from '../../../../server/bootstrap/internal/plugin-slots.js'
import type { BusinessId } from '../../../../server/bootstrap/internal/business-runtime.js'

type Slots = ReturnType<typeof createPluginSlots>
type Workers = ReturnType<typeof createWorkerService>
type BusinessFixture = Pick<Slots, 'tasks' | 'releases' | 'bots'> & {
  shutdown(): void
  dir: string
  host: ReturnType<typeof createBusinessPlugins>
  workers: Workers
  eventBus: ReturnType<typeof createEventBus>
  hasLiveExecution: Mock<() => boolean>
  scheduler: MockInstance<Slots['tasks']['tick']>
  reports: MockInstance<Workers['outbox']['due']>
  send: Mock<IAgentSupervisor['sendTurn']>
}

export function fixture(enabled: BusinessId[], taskLauncher?: TaskBotLauncher, dir = mkdtempSync(join(tmpdir(), 'hb-business-'))): BusinessFixture {
  const path = join(dir, 'state.db')
  const storage = createSqliteStorage(path)
  const eventBus = createEventBus()
  const workers = createWorkerService(path, eventBus)
  const { tasks, releases, bots } = createPluginSlots(
    dir,
    path,
    {
      storage,
      eventBus,
      botsRootDir: dir,
      sessionService: {} as BotServiceOptions['sessionService']
    },
    { listKinds: () => [] } as unknown as IAgentRegistry
  )
  const send = vi.fn<IAgentSupervisor['sendTurn']>()
  const scheduler = vi.spyOn(tasks, 'tick')
  const reports = vi.spyOn(workers.outbox, 'due')
  const hasLiveExecution = vi.fn(() => false)
  const host = createBusinessPlugins(
    {
      tasks,
      workers,
      eventBus,
      hasLiveExecution,
      taskLauncher,
      queue: {
        path,
        storage,
        send,
        session: (sessionId) =>
          ({
            sessionId,
            management: 'active',
            status: 'idle',
            agentMode: 'structured',
            ...(sessionId === 'p' ? { botId: 'b' } : { createdBySessionId: 'p', createdByBotId: 'b' })
          }) as SessionRecord
      }
    },
    enabled
  )
  let closed = false
  function shutdown() {
    if (closed) return
    closed = true
    host.close()
    releases.close()
    tasks.close()
    workers.close()
    storage.close()
  }
  onTestFinished(() => {
    shutdown()
    rmSync(dir, { recursive: true, force: true })
  })
  return { shutdown, dir, host, tasks, workers, eventBus, hasLiveExecution, scheduler, reports, send, releases, bots }
}
