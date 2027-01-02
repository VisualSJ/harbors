import { expect } from '@playwright/test'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { RPC_METHOD, type TaskRecord, type SessionRecord, type BotRecord } from '@harbor/contracts'
import { startHarborDaemon } from '../../../../server/dist/index.js'
import { connectRpcClient } from '../../../../cli/dist/rpc-client/index.js'
import { legacyStart } from '../../../e2e/legacy-chat-fixture.js'
import { test } from '../../fixtures/harbor.js'
import { taskCenter } from '../../pages/task-center.js'

test.use({
  offlineAgent: true,
  seed: {
    async prepare(harborHome) {
      const daemon = await startHarborDaemon({ harborHome, wsHost: '127.0.0.1', wsPort: 0, nodeLoopbackOnly: true })
      let id: string
      try {
        const rpc = await connectRpcClient({ harborHome, autoStart: false })
        if (!rpc.ok) throw Error(rpc.error.message)
        try {
          const call = async <T>(method: string, params: object) => {
            const result = await rpc.value.call<T>(method, params)
            if (!result.ok) throw Error(result.error.message)
            return result.value
          }
          const { botId } = await call<BotRecord>(RPC_METHOD.BOT_CREATE, { name: '研发', agentKind: 'delegation-fixture' })
          const { sessionId } = await call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, { botId, title: '原始会话' })
          const change = (params: object) => call<TaskRecord>(RPC_METHOD.TASK_CHANGE, params)
          const parent = await change({ action: 'create', fields: { title: '发布' } })
          id = (await change({ action: 'create', fields: { title: '接口联调', parent: parent.id } })).id
          await change({ action: 'link', id, sessionId })
          await change({ action: 'edit', id, fields: { assigneeBotId: botId } })
          await change({ action: 'take', id })
        } finally { await rpc.value.close() }
      } finally { await daemon.shutdown() }
      legacyStart(join(harborHome, 'data', 'state.db'), id)
    }
  }
})

test('旧版已启动子任务只在用户向原会话发话时接续', async ({ page, listTasks }) => {
  const harborHome = process.env.HARBOR_HOME!
  const task = (await listTasks()).find(t => t.parent)!
  const sessionId = task.sessionIds![0]!
  const tasks = taskCenter(page)
  await tasks.open()
  await tasks.item(task.title).first().click()
  await page.locator('[data-task-target="session:' + sessionId + '"]').first().click({ timeout: 5000 })
  const composer = page.locator('.hb-chat__textarea:visible').first()
  await composer.fill('核对接口')
  const rpc = await connectRpcClient({ harborHome, autoStart: false, managedSessionId: sessionId })
  if (!rpc.ok) throw Error(rpc.error.message)
  try {
    const current = async () => {
      const result = await rpc.value.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { boundOnly: true })
      if (!result.ok) throw Error(result.error.message)
      return result.value
    }
    const note = () => rpc.value.call(RPC_METHOD.TASK_CHANGE, { action: 'comment', id: task.id, note: '核对中' })
    expect(await current()).toMatchObject([{ id: task.id, status: 'in_progress', sessionRelation: 'linked' }])
    expect((await note()).ok).toBe(false)
    await composer.press('Enter')
    await expect(page.getByText('Echo[核对接口]', { exact: true }).filter({ visible: true }).first()).toBeVisible()
    expect(await current()).toMatchObject([{ id: task.id, launchSessionId: sessionId, sessionRelation: 'execution' }])
    expect((await note()).ok).toBe(true)
    const log = await readFile(join(harborHome, 'adapter-log.jsonl'), 'utf8')
    expect(log.trim().split('\n').map(s => JSON.parse(s).userPrompt)).toEqual(['核对接口'])
  } finally { await rpc.value.close() }
})
