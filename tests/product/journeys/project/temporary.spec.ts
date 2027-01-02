import { expect } from '@playwright/test'
import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { connectRpcClient } from '../../../../cli/dist/rpc-client/index.js'
import { test } from '../../fixtures/harbor.js'

test.use({ offlineAgent: true })

test('临时目录在确认前不登记，刷新和转正式保留原会话', async ({ page, listTasks }) => {
  await listTasks()
  const harborHome = process.env.HARBOR_HOME!
  const folder = join(process.env.HOME!, 'Temporary Demo')
  await mkdir(folder)
  const cwd = await realpath(folder)
  const client = await connectRpcClient({ harborHome, autoStart: false })
  if (!client.ok) throw Error(client.error.message)
  const rpc = client.value
  async function projects() {
    const reply = await rpc.call<WorkspaceInfo[]>('workspace.list', {})
    if (!reply.ok) throw Error(reply.error.message)
    return reply.value.filter(ws => ws.path === cwd)
  }
  try {
    await page.getByRole('button', { name: '项目', exact: true }).first().click()
    await page.getByRole('button', { name: '添加项目' }).first().click()
    await page.getByText('临时对话', { exact: true }).click()
    const input = page.locator('#hb-ws-repo-path input')
    await input.fill(join(folder, 'missing'))
    await page.getByRole('button', { name: '仅本次使用' }).click()
    await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible()
    expect(await projects()).toEqual([])
    expect(await rpc.call('session.list', {})).toMatchObject({ ok: true, value: [] })
    await input.fill(folder)
    await page.getByRole('button', { name: '仅本次使用' }).click()
    await expect(page.getByText('无项目', { exact: true }).first()).toBeVisible()
    const sessions = await rpc.call<SessionRecord[]>('session.list', {})
    if (!sessions.ok) throw Error(sessions.error.message)
    const session = sessions.value.find(s => s.cwd === cwd)!
    expect(session.agentKind).toBe('delegation-fixture')
    await expect(page).toHaveURL(new RegExp(session.sessionId))
    expect(await projects()).toEqual([])
    const composer = page.locator('.hb-chat__textarea:visible').first()
    await composer.fill('before promotion')
    await composer.press('Enter')
    await expect(page.getByText('Echo[before promotion]', { exact: true }).first()).toBeVisible()
    await page.reload()
    await expect(page.getByText('Echo[before promotion]', { exact: true }).first()).toBeVisible()
    await composer.fill('draft')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('.hb-mobile-nav-trigger:visible').first().click()
    const row = page.locator('.hb-sidebar__row').filter({ hasText: cwd })
    const promote = async () => {
      await row.hover()
      await row.getByRole('button', { name: /更多操作/ }).click()
      await page.getByText('注册为项目', { exact: true }).first().click()
    }
    await promote()
    await page.getByRole('button', { name: '取消' }).click()
    expect(await projects()).toEqual([])
    await promote()
    await page.getByRole('button', { name: '注册为项目' }).click()
    await expect.poll(projects).toMatchObject([{ workspaceId: session.workspaceId }])
    await expect(page.getByText('Temporary Demo', { exact: true }).first()).toBeVisible()
    await expect(page).toHaveURL(new RegExp(session.sessionId))
    await page.setViewportSize({ width: 1440, height: 960 })
    await expect(composer).toHaveValue('draft')
    await composer.fill('after promotion')
    await composer.press('Enter')
    await expect(page.getByText('Echo[after promotion]', { exact: true }).first()).toBeVisible()
    await expect(page.getByText('Echo[before promotion]', { exact: true }).first()).toBeVisible()
  } finally {
    await rpc.close()
  }
})
