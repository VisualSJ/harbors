import { expect } from '@playwright/test'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { RPC_METHOD, type BotRecord, type PluginStatus, type TaskRecord } from '@harbor/contracts'
import { connectRpcClient } from '../../../../cli/dist/rpc-client/index.js'
import { test } from '../../fixtures/harbor.js'
import { publishDelegationRelease } from '../../../e2e/delegation-fixture.js'
import { taskCenter } from '../../pages/task-center.js'

test.use({ offlineAgent: true })

for (const width of [1440, 390]) {
  test(`发布新版：子任务原会话返工、解除依赖与用户验收（${width}）`, async ({ page, listTasks }) => {
    const harborHome = process.env.HARBOR_HOME!
    const connect = async (managedSessionId?: string) => {
      const result = await connectRpcClient({ harborHome, autoStart: false, managedSessionId })
      if (!result.ok) throw Error(result.error.message)
      return result.value
    }
    const user = await connect()
    const clients = [user]
    const change = async (params: object, rpc = user) => {
      const result = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, params)
      if (!result.ok) throw Error(result.error.message)
      return result.value
    }
    const record = async (id: string) => (await listTasks()).find(t => t.id === id)!
    const owner = async (id: string) => {
      await expect.poll(async () => (await record(id)).launchSessionId).toBeTruthy()
      const session = (await record(id)).launchSessionId!
      const rpc = await connect(session)
      clients.push(rpc)
      return { session, rpc, act: (action: string, target = id, note?: string) => change({ action, id: target, note }, rpc) }
    }
    const turns = async (session: string) => (await readFile(join(harborHome, 'adapter-log.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.sessionId === session)
      .map(row => row.userPrompt as string)
    try {
      const bot = await user.call<BotRecord>(RPC_METHOD.BOT_CREATE, { name: '研发', agentKind: 'delegation-fixture' })
      if (!bot.ok) throw Error(bot.error.message)
      const create = (title: string, parent?: string, depends?: string[]) =>
        change({ action: 'create', fields: { title, parent, depends, assigneeBotId: bot.value.botId } })
      const root = await create('发布新版')
      const api = await create('接口 P0', root.id)
      const ui = await create('界面 P1', root.id, [api.id])
      const research = await create('调研 P2', root.id)
      await change({ action: 'start', id: api.id })
      const child = await owner(api.id)
      const tasks = taskCenter(page)
      await tasks.open()
      await page.setViewportSize({ width, height: 844 })
      if (width === 390) await page.locator('.hb-mobile-nav-trigger:visible').first().click()
      await tasks.item(root.title).first().click({ timeout: 5000 })
      const click = (name: string) => page.getByRole('button', { name, exact: true }).first().click({ timeout: 5000 })
      await click('启动执行')
      const parent = await owner(root.id)
      expect(parent.session).not.toBe(child.session)
      await change({ action: 'comment', id: api.id, note: '保留接口兼容性', attention: 'request' }, parent.rpc)
      await expect.poll(() => turns(child.session)).toContainEqual(expect.stringContaining('request ' + api.id))
      await parent.act('start', research.id)
      const independent = await owner(research.id)
      const repoPath = join(process.env.HOME!, 'api')
      await mkdir(repoPath)
      const project = await user.call<{ workspaceId: string }>(RPC_METHOD.WORKSPACE_REGISTER, { repoPath, name: 'API' })
      if (!project.ok) throw Error(project.error.message)
      const workspaceId = project.value.workspaceId
      const implement = async (initialPrompt: string) => {
        const sender = { parentSessionId: child.session, fromBotSession: child.session }
        const worker = await child.rpc.call<{ sessionId: string; dispatchId: string }>(RPC_METHOD.WORKER_START, {
          ...sender, workspaceId, initialPrompt, requestId: initialPrompt
        })
        if (!worker.ok) throw Error(worker.error.message)
        const reply = await child.rpc.call(RPC_METHOD.WORKER_WAIT, {
          ...sender, dispatchId: worker.value.dispatchId, timeoutMs: 5000
        })
        expect(reply).toMatchObject({ ok: true, value: {
          dispatch: { status: 'completed', taskId: api.id }, summary: { assistantReply: 'Echo[' + initialPrompt + ']' }
        } })
        return worker.value
      }
      const first = await implement('implement-api')
      await child.act('submitReview', api.id, '接口已实现，单测通过，缺边界用例')
      await expect(parent.act('start', ui.id)).rejects.toThrow(/依赖/)
      await expect.poll(() => turns(parent.session)).toContainEqual(expect.stringContaining('review ' + api.id))
      await parent.act('returnReview', api.id, '补边界测试')
      await expect.poll(() => turns(child.session)).toContainEqual(expect.stringContaining('return ' + api.id))
      expect((await record(api.id)).launchSessionId).toBe(child.session)
      const second = await implement('add-boundary-test')
      expect(second.sessionId).toBe(first.sessionId)
      expect(second.dispatchId).not.toBe(first.dispatchId)
      await child.act('submitReview', api.id, '边界测试已通过')
      await parent.act('complete', api.id)
      expect((await record(ui.id)).status).toBe('todo')
      expect((await record(ui.id)).launchSessionId).toBeUndefined()
      await parent.act('start', ui.id)
      await (await owner(ui.id)).act('submitReview', ui.id, '界面已联调')
      await independent.act('submitReview', research.id, '调研完成')
      for (const task of [ui, research]) await parent.act('complete', task.id)
      await parent.act('submitReview', root.id, '整体联调通过，风险已记录')
      await expect(parent.act('complete')).rejects.toThrow(/无权/)
      await click('验收通过并完成')
      await expect.poll(async () => (await record(root.id)).status).toBe('done')
      expect((await turns(child.session)).filter(text => text.includes('return ' + api.id))).toHaveLength(1)
      expect(await turns(first.sessionId)).toEqual(['implement-api', 'add-boundary-test'])
    } finally {
      await Promise.all(clients.map(client => client.close()))
    }
  })
}

test('负责会话先发送用户排队消息，再处理任务通知，停用任务后仍可对话', async ({ page, listTasks }) => {
  const harborHome = process.env.HARBOR_HOME!
  const connection = await connectRpcClient({ harborHome, autoStart: false })
  if (!connection.ok) throw Error(connection.error.message)
  const rpc = connection.value
  async function call<T>(method: string, params: object) {
    const result = await rpc.call<T>(method, params)
    if (!result.ok) throw Error(result.error.message)
    return result.value
  }
  try {
    const bot = await call<BotRecord>(RPC_METHOD.BOT_CREATE, { name: '排队验证', agentKind: 'delegation-fixture' })
    const title = '核对清单'
    const { id } = await call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
      action: 'create', fields: { title, description: '[HOLD_UNTIL_RELEASE]', assigneeBotId: bot.botId }
    })
    await call(RPC_METHOD.TASK_CHANGE, { action: 'start', id })
    await expect.poll(async () => (await listTasks())[0]?.launchSessionId).toBeTruthy()
    const session = (await listTasks())[0]!.launchSessionId!
    const tasks = taskCenter(page)
    await tasks.open()
    await tasks.item(title).first().click()
    await page.locator('[data-task-target="session:' + session + '"]').first().click({ timeout: 5000 })
    const composer = page.locator('.hb-chat__textarea:visible').first()
    await composer.fill('请先核对风险')
    await composer.press('Enter')
    await expect(page.getByRole('region', { name: '待发送消息' })).toContainText('请先核对风险')
    await call(RPC_METHOD.TASK_CHANGE, { action: 'comment', id, note: '核对进展', attention: 'request' })
    const log = async () => (await readFile(join(harborHome, 'adapter-log.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line).userPrompt)
    expect(await log()).toHaveLength(1)
    await publishDelegationRelease(join(harborHome, 'release.flag'), 'finished')
    await expect.poll(log).toEqual([
      expect.stringContaining('[HOLD_UNTIL_RELEASE]'), '请先核对风险', expect.stringContaining('request ' + id)
    ])
    const status = await call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, { action: 'status', businessVersion: 1 })
    const task = status.find(row => row.id === 'task')!
    await call(RPC_METHOD.DAEMON_PLUGINS, {
      action: 'setEnabled', businessVersion: 1, id: 'task', revision: task.revision,
      generation: task.business!.generation, enabled: false
    })
    await expect(page).toHaveURL(new RegExp(session))
    await composer.fill('接着讨论')
    await composer.press('Enter')
    await expect(page.getByText('Echo[接着讨论]', { exact: true }).first()).toBeVisible()
  } finally {
    await rpc.close()
  }
})

for (const width of [1440, 390]) {
  test(`上级会话串行处理简单子项，复用项目 Worker 并独立记录返工与交付（${width}）`, async ({ page, listTasks }) => {
    const harborHome = process.env.HARBOR_HOME!
    const connect = async (managedSessionId?: string) => {
      const client = await connectRpcClient({ harborHome, autoStart: false, managedSessionId })
      if (!client.ok) throw Error(client.error.message)
      return client.value
    }
    const user = await connect()
    const clients = [user]
    async function call<T>(rpc: typeof user, method: string, params: object) {
      const result = await rpc.call<T>(method, params)
      if (!result.ok) throw Error(method + ' ' + result.error.message)
      return result.value
    }
    try {
      const { botId } = await call<BotRecord>(user, RPC_METHOD.BOT_CREATE, {
        name: '发布助手', agentKind: 'delegation-fixture'
      })
      const create = (title: string, parent?: string, depends?: string[]) =>
        call<TaskRecord>(user, RPC_METHOD.TASK_CHANGE, {
          action: 'create', fields: { title, parent, depends, assigneeBotId: botId }
        })
      const root = await create('更新发布文档')
      const first = await create('补充参数表', root.id)
      const next = await create('更新调用示例', root.id, [first.id])
      const record = async (id: string) => (await listTasks()).find(t => t.id === id)!
      const tasks = taskCenter(page)
      await tasks.open()
      await page.setViewportSize({ width, height: 844 })
      if (width === 390) await page.locator('.hb-mobile-nav-trigger:visible').first().click()
      await tasks.item(root.title).first().click()
      await page.getByRole('button', { name: '启动执行', exact: true }).first().click()
      await expect.poll(async () => (await record(root.id)).launchSessionId).toBeTruthy()
      const parentSessionId = (await record(root.id)).launchSessionId!
      const parent = await connect(parentSessionId)
      clients.push(parent)
      const checkOwner = async () => {
        const sessions = await call<{ sessionId: string; botId?: string }[]>(user, RPC_METHOD.SESSION_LIST, { includeArchived: true })
        expect(sessions.filter(s => s.botId === botId).map(s => s.sessionId)).toEqual([parentSessionId])
      }
      await checkOwner()
      const start = (id: string) => call<TaskRecord>(parent, RPC_METHOD.TASK_CHANGE, {
        action: 'start', id, inlineParent: true
      })
      const act = (id: string, action: string, note?: string) =>
        call<TaskRecord>(parent, RPC_METHOD.TASK_CHANGE, { id, action, note })
      const repoPath = join(process.env.HOME!, 'release-docs')
      await mkdir(repoPath)
      const { workspaceId } = await call<{ workspaceId: string }>(user, RPC_METHOD.WORKSPACE_REGISTER, {
        repoPath, name: '发布文档'
      })
      const sender = { parentSessionId, fromBotSession: parentSessionId }
      const implement = async (taskId: string, initialPrompt: string, expectedPrompt = initialPrompt) => {
        // No reuseSessionId hint: the scheduler must select the previous project session.
        const worker = await call<{ sessionId: string; dispatchId: string }>(parent, RPC_METHOD.WORKER_START, {
          ...sender, workspaceId, taskId, initialPrompt, requestId: initialPrompt
        })
        expect(worker.sessionId).toBeTruthy()
        expect(worker.dispatchId).toBeTruthy()
        const reply = await call(parent, RPC_METHOD.WORKER_WAIT, {
          ...sender, dispatchId: worker.dispatchId, timeoutMs: 5000
        })
        expect(reply).toMatchObject({
          dispatch: { dispatchId: worker.dispatchId, taskId, parentSessionId, status: 'completed' },
          summary: { assistantReply: 'Echo[' + expectedPrompt + ']' }
        })
        await checkOwner()
        return worker
      }

      expect((await start(first.id)).status).toBe('in_progress')
      const table = await implement(first.id, 'write-parameter-table')
      expect((await act(first.id, 'submitReview', '参数表已核对')).status).toBe('pending_review')
      await expect(start(next.id)).rejects.toThrow(/依赖/)
      expect((await act(first.id, 'complete')).status).toBe('done')
      expect((await record(next.id)).status).toBe('todo')
      expect((await start(next.id)).status).toBe('in_progress')
      const handoff = `Current dispatch task "${next.id}". Supersedes the previous task and any cached HARBOR_TASK_ID. ` +
        'Reuse verified context only. Report changes, tests and blockers.\n'
      const example = await implement(next.id, 'write-example', handoff + 'write-example')
      expect(example.sessionId).toBe(table.sessionId)
      expect((await act(next.id, 'submitReview', '示例初稿已验证')).status).toBe('pending_review')
      expect((await act(next.id, 'returnReview', '补充空参数示例')).status).toBe('in_progress')
      expect((await record(first.id)).status).toBe('done')
      const revision = await implement(next.id, 'add-empty-example')
      expect(revision.sessionId).toBe(table.sessionId)
      expect(new Set([table.dispatchId, example.dispatchId, revision.dispatchId]).size).toBe(3)
      await act(next.id, 'submitReview', '空参数示例已验证')
      await act(next.id, 'complete')
      await act(root.id, 'submitReview', '参数表和调用示例已核对')
      await page.getByRole('button', { name: '验收通过并完成', exact: true }).first().click()
      await expect.poll(async () => (await record(root.id)).status).toBe('done')
      await page.reload()
      await checkOwner()
      const reviews = async (id: string) => {
        const task = await record(id)
        expect(task.status).toBe('done')
        return task.history.filter(h => ['submitReview', 'returnReview'].includes(h.action))
          .map(h => [h.action, h.note])
      }
      expect(await reviews(first.id)).toEqual([['submitReview', '参数表已核对']])
      expect(await reviews(next.id)).toEqual([
        ['submitReview', '示例初稿已验证'], ['returnReview', '补充空参数示例'], ['submitReview', '空参数示例已验证']
      ])
      expect(await reviews(root.id)).toEqual([['submitReview', '参数表和调用示例已核对']])
      const dispatches = await call<{ dispatchId: string; taskId: string }[]>(user, RPC_METHOD.WORKER_DISPATCHES, {
        sessionId: table.sessionId
      })
      expect(dispatches).toHaveLength(3)
      expect(dispatches).toEqual(expect.arrayContaining([
        expect.objectContaining({ dispatchId: table.dispatchId, taskId: first.id }),
        expect.objectContaining({ dispatchId: example.dispatchId, taskId: next.id }),
        expect.objectContaining({ dispatchId: revision.dispatchId, taskId: next.id })
      ]))
    } finally {
      await Promise.all(clients.map(client => client.close()))
    }
  })
}
