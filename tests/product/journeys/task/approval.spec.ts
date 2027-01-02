import { expect } from '@playwright/test'
import { RPC_METHOD, type BotRecord, type SessionRecord } from '@harbor/contracts'
import { connectRpcClient } from '../../../../cli/dist/rpc-client/index.js'
import { runCli } from '../../../../cli/dist/entry/index.js'
import { test } from '../../fixtures/harbor.js'

test.use({ offlineAgent: true })

test('在原会话批准循环任务，确认前没有草稿，刷新后只有一条排期', async ({ page, listTasks }) => {
  test.setTimeout(60000)
  const harborHome = process.env.HARBOR_HOME!
  const connection = await connectRpcClient({ harborHome, autoStart: false })
  if (!connection.ok) throw Error(connection.error.message)
  const client = connection.value
  try {
    const bot = await client.call<BotRecord>(RPC_METHOD.BOT_CREATE, { name: '选题助手', agentKind: 'delegation-fixture' })
    if (!bot.ok) throw Error(bot.error.message)
    const botId = bot.value.botId
    const session = await client.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, { botId })
    if (!session.ok) throw Error(session.error.message)
    const sessionId = session.value.sessionId
    const named = await client.call(RPC_METHOD.SESSION_RENAME, { sessionId, title: '审核选题计划' })
    if (!named.ok) throw Error(named.error.message)
    process.env.HARBOR_SESSION_ID = sessionId
    const acceptance = ['检索', '提取', '评估', '去重', '筛选', '写入', '核验', '汇总']
      .map(label => '- [ ] ' + label).join('\n')
    let output = ''
    const code = await runCli(['task', 'create', '--title', '每日选题', '--acceptance', acceptance, '--bot', botId,
      '--every', 'daily', '--time', '06:00', '--timezone', 'Asia/Shanghai', '--json', '--home', harborHome],
    { stdout: s => { output = s }, stderr: s => { output = s } })
    expect(code, output).toBe(0)
    expect(JSON.parse(output).data.status).toBe('pending')
    expect(await listTasks()).toHaveLength(0)
    await page.getByRole('button', { name: 'Bots', exact: true }).click()
    await page.getByRole('button', { name: '展开会话列表 · 选题助手' }).click()
    await page.getByText('审核选题计划', { exact: true }).first().click()
    const confirm = page.getByRole('button', { name: /允许并执行|Allow and apply/ })
    await expect(confirm).toBeVisible()
    await confirm.click()
    await expect.poll(listTasks).toMatchObject([{ title: '每日选题', acceptance, assigneeBotId: botId,
      schedule: { recurrence: { frequency: 'daily', timeOfDay: '06:00', timeZone: 'Asia/Shanghai' } } }])
    await expect(page.getByText(/任务回执|Task receipts/).first()).toBeVisible()
    const receiptId = JSON.parse(output).data.requestId
    const receiptCode = await runCli(['task', 'approval', receiptId, '--json', '--home', harborHome],
      { stdout: s => { output = s }, stderr: s => { output = s } })
    expect(receiptCode, output).toBe(0)
    const saved = (await listTasks())[0]!
    expect(JSON.parse(output).data).toMatchObject({ status: 'applied', taskId: saved.id, nextRunAt: saved.schedule!.at })
    // Creating a schedule does not make this conversation its execution owner.
    const denied = await runCli(['task', 'edit', saved.id, '--acceptance', acceptance,
      '--every', 'daily', '--time', '07:00', '--timezone', 'Asia/Shanghai',
      '--json', '--home', harborHome], { stdout: s => { output = s }, stderr: s => { output = s } })
    expect(denied).not.toBe(0)
    expect(output).toContain('负责范围')
    await page.reload()
    await expect(page.getByRole('button', { name: 'Bots', exact: true })).toBeVisible()
    await expect(confirm).toHaveCount(0)
    expect(await listTasks()).toHaveLength(1)
    expect((await listTasks())[0]?.schedule?.recurrence?.timeOfDay).toBe('06:00')
  } finally {
    delete process.env.HARBOR_SESSION_ID
    await client.close()
  }
})

test('用户在批准创建前修改执行时间，等待中的申请者收到最终排期', async ({ page, listTasks }) => {
  test.setTimeout(60000)
  const harborHome = process.env.HARBOR_HOME!
  const connection = await connectRpcClient({ harborHome, autoStart: false })
  if (!connection.ok) throw Error(connection.error.message)
  const client = connection.value
  try {
    const bot = await client.call<BotRecord>(RPC_METHOD.BOT_CREATE, { name: '选题助手', agentKind: 'delegation-fixture' })
    if (!bot.ok) throw Error(bot.error.message)
    const botId = bot.value.botId
    const session = await client.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, { botId, title: '审核选题计划' })
    if (!session.ok) throw Error(session.error.message)
    process.env.HARBOR_SESSION_ID = session.value.sessionId
    await page.getByRole('button', { name: 'Bots', exact: true }).click()
    await page.getByRole('button', { name: '展开会话列表 · 选题助手' }).click()
    await page.getByText('审核选题计划', { exact: true }).first().click()
    let output = ''
    const waiting = runCli(['task', 'create', '--title', '每日选题', '--bot', botId,
      '--every', 'daily', '--time', '07:00', '--timezone', 'Asia/Shanghai', '--wait', '45',
      '--json', '--home', harborHome], { stdout: s => { output = s }, stderr: s => { output = s } })
    const edit = page.getByRole('button', { name: '修改', exact: true })
    await expect(edit).toBeVisible({ timeout: 22000 })
    await edit.click()
    await page.getByLabel('执行时间', { exact: true }).fill('08:30')
    await expect(page.getByText('修改后预览')).toBeVisible()
    expect(await listTasks()).toEqual([])
    await page.getByRole('button', { name: '确认并执行', exact: true }).click()
    expect(await waiting, output).toBe(0)
    expect(JSON.parse(output).data).toMatchObject({
      status: 'applied', taskId: (await listTasks())[0]!.id, command: { recurrence: { timeOfDay: '08:30' } }
    })
    expect((await listTasks())[0]?.schedule?.recurrence?.timeOfDay).toBe('08:30')
    await page.reload()
    await expect(page.getByRole('button', { name: 'Bots', exact: true })).toBeVisible()
    expect(await listTasks()).toHaveLength(1)
  } finally {
    delete process.env.HARBOR_SESSION_ID
    await client.close()
  }
})
