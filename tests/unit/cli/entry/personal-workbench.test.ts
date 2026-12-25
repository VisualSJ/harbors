import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runTask } from '../../../../cli/entry/internal/task.js'
import { runHubCommand } from '../../../../cli/cmd-daemon/internal/hub-cmd.js'

const call = vi.hoisted(() => vi.fn(async () => ({
  ok: true, value: { pending: [], devices: [], upstreams: [] }
})))
vi.mock('../../../../cli/rpc-client/index.js', () => ({
  resolveHarborHome: () => '',
  connectRpcClient: async () => ({ ok: true, value: { call, close: vi.fn() } })
}))
beforeEach(() => {
  for (const key of ['HARBOR_MANAGED_AGENT', 'HARBOR_SESSION_ID', 'HARBOR_BOT_SESSION_ID', 'HARBOR_BOT_ID', 'HARBOR_WORKER_OWNER']) {
    vi.stubEnv(key, '')
    delete process.env[key]
  }
})
afterEach(() => {
  vi.unstubAllEnvs()
  call.mockClear()
})

it('allows CLI pairing approvals directly without --full-trust, tolerates legacy --full-trust, and keeps denials separate', async () => {
  const decide = (flags: Record<string, boolean>) =>
    runHubCommand({ subcommand: 'decide', flags, json: true, positionals: ['request'] })
  expect((await decide({})).exitCode).toBe(2)
  expect((await decide({ allow: true, deny: true })).exitCode).toBe(2)
  expect(call).not.toHaveBeenCalled()
  expect((await decide({ allow: true })).exitCode).toBe(0)
  expect(call).toHaveBeenCalledWith('hub.manage', {
    action: 'decidePairing', requestId: 'request', allow: true
  })
  expect((await decide({ allow: true, 'full-trust': true })).exitCode).toBe(0)
  expect(call).toHaveBeenLastCalledWith('hub.manage', {
    action: 'decidePairing', requestId: 'request', allow: true
  })
  await decide({ deny: true })
  expect(call).toHaveBeenLastCalledWith('hub.manage', {
    action: 'decidePairing', requestId: 'request', allow: false
  })
})

it('keeps native task, recurrence and single-run modes distinct', async () => {
  const native = { agent: 'custom', value: 'review:quick' }
  const mode = { 'native-mode': 'custom:review:quick' }
  const task = (subcommand: string, flags: Record<string, string>) =>
    runTask({ subcommand, flags, positionals: subcommand === 'create' ? [] : ['123'] })
  expect((await task('edit', { ...mode, safety: 'plan' })).exitCode).toBe(2)
  expect((await task('edit', { 'native-mode': 'bad' })).exitCode).toBe(2)
  expect(call).not.toHaveBeenCalled()
  await task('create', { ...mode, title: 'Review' })
  expect(call).toHaveBeenLastCalledWith('task.change', expect.objectContaining({
    fields: expect.objectContaining({ nativeLaunchMode: native, launchSafetyMode: null })
  }))
  await task('edit', { safety: 'plan' })
  expect(call).toHaveBeenLastCalledWith('task.change', expect.objectContaining({
    fields: expect.objectContaining({ nativeLaunchMode: null, launchSafetyMode: 'plan' })
  }))
  await task('schedule', { ...mode, every: 'daily' })
  expect(call).toHaveBeenLastCalledWith('task.change', expect.objectContaining({
    recurrence: expect.objectContaining({ nativeLaunchMode: native })
  }))
  await task('run-now', mode)
  expect(call).toHaveBeenLastCalledWith('task.change', expect.objectContaining({
    action: 'runNow', runNowNativeLaunchMode: native
  }))
})
