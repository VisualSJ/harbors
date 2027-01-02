import { expect } from '@playwright/test'
import { hostKey } from '@harbor/contracts'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { startHarborDaemon } from '../../../../server/dist/index.js'
import { connectRpcClient } from '../../../../cli/dist/rpc-client/index.js'
import { delegationFixturePlugin } from '../../../e2e/delegation-fixture.js'
import { writeTrustedSingleFilePlugin } from '../../../e2e/task-fixture.js'
import { test } from '../../fixtures/harbor.js'

async function clientFor(harborHome: string) {
  const client = await connectRpcClient({ harborHome, autoStart: false })
  if (!client.ok) throw Error(client.error.message)
  const rpc = client.value
  return {
    close: () => rpc.close(),
    async call<T = unknown>(method: string, params: Record<string, unknown> = {}) {
      const result = await rpc.call<T>(method, params)
      if (!result.ok) throw Error(result.error.message)
      return result.value
    }
  }
}

test('Mini can browse Mac projects and create a Bot and temporary conversation on the paired Mac after reload', async ({ page, listTasks }) => {
  await listTasks()
  const home = process.env.HARBOR_HOME!
  const harborHome = join(home, 'peer')
  const repoPath = join(harborHome, 'Peer Demo')
  await mkdir(repoPath, { recursive: true })
  await writeTrustedSingleFilePlugin(join(harborHome, 'config', 'agents'), 'delegation-fixture.mjs', delegationFixturePlugin)
  const peer = await startHarborDaemon({ harborHome, wsHost: '127.0.0.1', wsPort: 0, nodeLoopbackOnly: true })
  try {
    const mini = await clientFor(home)
    const mac = await clientFor(harborHome)
    try {
      await mac.call('workspace.register', { repoPath, name: 'Peer Demo' })
      const bot = await mac.call<{ botId: string }>('bot.create', { name: 'Mac Research', agentKind: 'codex' })
      await mac.call('node.manage', { action: 'rename', name: 'Mac' })
      const { nodeId } = await mac.call<{ nodeId: string }>('node.manage', { action: 'enable' })
      const { sessionId } = await mac.call<{ sessionId: string }>('bot.createSession', { botId: bot.botId })
      await mini.call('node.manage', { action: 'rename', name: 'Mac' })
      await mini.call('node.manage', { action: 'enable' })
      const invite = await mini.call<{ url: string }>('node.manage', { action: 'invite', host: '127.0.0.1' })
      await Promise.all([
        mac.call('node.manage', { action: 'pair', link: invite.url, confirmNewHub: true }),
        (async () => {
          let requestId: string | undefined
          await expect.poll(async () => {
            const hub = await mini.call<{ pending: { kind: string; requestId: string }[] }>('hub.status')
            requestId = hub.pending.find(p => p.kind === 'node')?.requestId
            return requestId
          }).toBeTruthy()
          await mini.call('hub.manage', { action: 'decidePairing', requestId, allow: true })
        })()
      ])
      const task = await mini.call<{ id: string; version: number }>('task.change', {
        action: 'create', fields: { title: 'Check linked Mac session' }
      })
      await mini.call('task.change', {
        action: 'link', id: task.id, version: task.version, sessionId: hostKey(nodeId, sessionId),
        sessionSnapshot: { hostId: nodeId, hostName: 'Mac', scopeName: 'Mac Research', title: 'Test', kind: 'bot', lastState: 'idle' }
      })
      for (const reload of [false, true]) {
        if (reload) await page.reload()
        await page.getByRole('button', { name: /^Bots/ }).first().click({ timeout: 5000 })
        await expect(page.getByText('Mac Research', { exact: true }).first()).toBeVisible()
        await page.getByRole('button', { name: /^(项目|Projects)/ }).first().click({ timeout: 5000 })
        await expect(page.getByText('Peer Demo', { exact: true }).first()).toBeVisible()
        await page.getByRole('button', { name: /任务中心|Tasks/ }).first().click()
        const linked = page.locator('.task-tree__session').first()
        await expect(linked).toBeVisible()
        await linked.click()
        await expect(linked).toHaveAttribute('aria-current', 'page')
      }
      await page.getByRole('button', { name: /^Bots/ }).first().click()
      await page.getByRole('button', { name: '添加 Bot', exact: true }).click({ timeout: 3000 })
      await expect(page.locator('.hb-create-bot')).toBeVisible()
      const form = page.locator('.hb-create-bot')
      await form.getByRole('combobox').click()
      await page.getByRole('option', { name: 'Mac · ' + nodeId.slice(0, 12), exact: true }).click()
      await form.getByRole('radio', { name: /Delegation Fixture/ }).click({ timeout: 6000 })
      await form.getByRole('textbox', { name: /架构管家/ }).fill('Remote Editor')
      await form.getByRole('button', { name: '创建 Bot', exact: true }).click()
      await expect(form).toBeHidden()
      await expect(page.getByText('Remote Editor', { exact: true }).first()).toBeVisible()
      const named = (bot: { name: string }) => bot.name === 'Remote Editor'
      const created = (await mac.call<{ name: string; agentKind: string }[]>('bot.list')).filter(named)
      expect(created).toEqual([expect.objectContaining({ agentKind: 'delegation-fixture' })])
      expect((await mini.call<{ name: string }[]>('bot.list')).filter(named)).toHaveLength(0)

      const directory = join(harborHome, 'Peer Temporary')
      await mkdir(directory)
      await page.getByRole('button', { name: '项目', exact: true }).first().click()
      await page.getByRole('button', { name: '添加项目' }).first().click()
      await page.getByRole('dialog').getByRole('combobox').click()
      await page.getByRole('option', { name: 'Mac · ' + nodeId.slice(0, 12), exact: true }).click()
      await page.getByRole('radio', { name: '临时对话' }).click()
      await page.locator('#hb-ws-repo-path input').fill(directory)
      await page.getByRole('button', { name: '仅本次使用' }).click()
      const row = page.locator('.hb-sidebar__row').filter({ hasText: 'Peer Temporary' })
      await expect(row).toBeVisible()
      const matching = async (client: typeof mac) =>
        (await client.call<{ path: string }[]>('workspace.list')).filter(ws => ws.path.endsWith('Peer Temporary'))
      expect(await matching(mac)).toEqual([])
      await row.hover()
      await row.getByRole('button', { name: /更多操作/ }).click()
      await page.getByText('注册为项目', { exact: true }).first().click()
      await page.getByRole('button', { name: '注册为项目' }).click()
      await expect.poll(() => matching(mac)).toHaveLength(1)
      expect(await matching(mini)).toEqual([])
      await expect(page.getByText('Peer Temporary', { exact: true }).first()).toBeVisible()
    } finally {
      await Promise.all([mini.close(), mac.close()])
    }
  } finally {
    await peer.shutdown()
  }
})
