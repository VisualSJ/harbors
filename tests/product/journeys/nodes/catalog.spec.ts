import { expect } from '@playwright/test'
import { hostKey } from '@harbor/contracts'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { startHarborDaemon } from '../../../../server/dist/index.js'
import { connectRpcClient } from '../../../../cli/dist/rpc-client/index.js'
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

test('Mini can browse Mac projects and Bots after pairing and reload', async ({ page, listTasks }) => {
  await listTasks()
  const home = process.env.HARBOR_HOME!
  const harborHome = join(home, 'peer')
  const repoPath = join(harborHome, 'Peer Demo')
  await mkdir(repoPath, { recursive: true })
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
    } finally {
      await Promise.all([mini.close(), mac.close()])
    }
  } finally {
    await peer.shutdown()
  }
})
