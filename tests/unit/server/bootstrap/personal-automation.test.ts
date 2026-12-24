import { expect, it, onTestFinished, vi } from 'vitest'
import { DEFAULT_DEVICE_CAPABILITIES, RPC_METHOD } from '@harbor/contracts'
import { createTaskService } from '@harbor/core'
import { createBusinessPlugins } from '../../../../server/bootstrap/internal/business-plugins.js'
import { createWorkerHarness } from '../rpc-dispatcher/worker-harness.js'

it('executes personal recurring Bot tasks in-place, auto-finishes calendar runs, and hibernates automated sessions', async () => {
  let now = Date.UTC(2026, 11, 20, 8)
  const tasks = createTaskService(':memory:', { nodeId: 'a'.repeat(64), now: () => now })
  onTestFinished(() => tasks.close())
  const h = createWorkerHarness(tasks)
  const bot = await h.botService.create({ name: 'Scheduled', agentKind: 'claude' })
  if (!bot.ok) throw Error(bot.error.message)
  const hibernated: string[] = []
  let sessionIdle = false
  const runtime = createBusinessPlugins({
    tasks, ...h.business, hasLiveExecution: () => false,
    queue: {
      path: ':memory:', storage: h.storage,
      session: id => h.sessionService.getSession(id),
      send: (id, content, options) => h.supervisor.sendTurn(id, content, options)
    },
    taskLauncher: {
      hasBot: id => !!h.botService.get(id),
      isSessionRunning: id => !sessionIdle && h.sessionService.getSession(id)?.status === 'running',
      isSessionIdleAfterTurn: () => sessionIdle,
      hibernateSession: (id) => {
        hibernated.push(id)
      },
      async startConversation(id, title, prompt, options) {
        const created = await h.botService.createSession(id, title, options)
        if (!created.ok) throw Error(created.error.message)
        const { sessionId } = created.value
        return { sessionId, kickoff: () => h.supervisor.sendTurn(sessionId, prompt) }
      }
    }
  })
  onTestFinished(() => runtime.close())
  const phone = {
    ...h.ui, id: 'phone', clientKind: 'remote' as const, fullTrust: true, deviceId: 'phone',
    deviceCapabilities: { ...DEFAULT_DEVICE_CAPABILITIES, taskExecute: true }
  }
  h.dispatcher.handler.onConnect(phone)
  const result = await h.dispatcher.handler.onRpcRequest(phone, {
    id: 'schedule', method: RPC_METHOD.TASK_CHANGE,
    params: {
      action: 'create', fields: { title: 'Daily audit', assigneeBotId: bot.value.botId },
      recurrence: { mode: 'calendar', frequency: 'daily', interval: 1, timeOfDay: '09:00',
        timeZone: 'UTC', missedPolicy: 'catch_up_once' }
    }
  })
  expect(result.error).toBeUndefined()
  const task = tasks.list()[0]!
  expect(task.executionGrant).toBeUndefined()
  // Revoking / disconnecting the creating device never pauses personal automation
  h.dispatcher.handler.onDisconnect(phone)
  runtime.tick()
  expect(h.turns).toEqual([])
  now += 3600000
  runtime.tick()
  await vi.waitFor(() => expect(h.turns).toHaveLength(1))
  expect(tasks.list()).toHaveLength(1)
  const running = tasks.list()[0]!
  expect(running).toMatchObject({ id: task.id, status: 'in_progress', sessionId: h.turns[0]!.sessionId })
  expect(running.runs).toHaveLength(1)
  expect(running.runs?.[0]).toMatchObject({ status: 'running', sessionId: h.turns[0]!.sessionId })
  expect(h.turns[0]!.content).toContain('Daily audit')
  const createdSession = h.sessionService.getSession(h.turns[0]!.sessionId)
  expect(createdSession?.botId).toBe(bot.value.botId)
  expect(createdSession?.launch?.automated).toBe(true)
  expect(createdSession?.title).toContain('Daily audit · 12-20 09:00')

  // Once the calendar Bot finishes its turn and returns to idle, the cycle auto-finishes & hibernates
  sessionIdle = true
  runtime.tick()
  const settled = tasks.list()[0]!
  expect(settled.status).toBe('todo')
  expect(settled.activeCycleRunId).toBeUndefined()
  expect(settled.runs?.[0]?.status).toBe('done')
  expect(hibernated).toEqual([h.turns[0]!.sessionId])
})
