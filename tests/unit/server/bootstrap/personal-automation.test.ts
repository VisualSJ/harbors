import { expect, it, onTestFinished, vi } from 'vitest'
import { DEFAULT_DEVICE_CAPABILITIES, RPC_METHOD } from '@harbor/contracts'
import { createTaskService } from '@harbor/core'
import { createBusinessPlugins } from '../../../../server/bootstrap/internal/business-plugins.js'
import { createWorkerHarness } from '../rpc-dispatcher/worker-harness.js'

it('executes the next personal recurrence after the trusted creating device is revoked', async () => {
  let now = Date.UTC(2026, 11, 20, 8)
  const tasks = createTaskService(':memory:', { nodeId: 'a'.repeat(64), now: () => now })
  onTestFinished(() => tasks.close())
  const h = createWorkerHarness(tasks)
  const bot = await h.botService.create({ name: 'Scheduled', agentKind: 'claude' })
  if (!bot.ok) throw Error(bot.error.message)
  const runtime = createBusinessPlugins({
    tasks, ...h.business, hasLiveExecution: () => false,
    queue: {
      path: ':memory:', storage: h.storage,
      session: id => h.sessionService.getSession(id),
      send: (id, content, options) => h.supervisor.sendTurn(id, content, options)
    },
    taskLauncher: {
      hasBot: id => !!h.botService.get(id),
      isSessionRunning: id => h.sessionService.getSession(id)?.status === 'running',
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
  const rule = tasks.list()[0]!
  expect(rule.executionGrant?.personalOwner).toBe(true)
  h.dispatcher.handler.onDisconnect(phone)
  tasks.revokeTaskGrantsForDevice(phone.deviceId)
  runtime.tick()
  expect(h.turns).toEqual([])
  now += 3600000
  runtime.tick()
  await vi.waitFor(() => expect(h.turns).toHaveLength(1))
  const runs = tasks.list().filter(t => t.sourceRuleId === rule.id)
  expect(runs).toMatchObject([{ status: 'in_progress', sessionId: h.turns[0]!.sessionId }])
  expect(h.turns[0]!.content).toContain('Daily audit')
  expect(h.sessionService.getSession(h.turns[0]!.sessionId)?.botId).toBe(bot.value.botId)
})
