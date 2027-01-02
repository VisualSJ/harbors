import { delegationFixturePlugin } from '../../e2e/delegation-fixture.js'
import { writeTrustedSingleFilePlugin } from '../../e2e/task-fixture.js'
import { test as base } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_METHOD, type TaskRecord } from '@harbor/contracts'
import { startHarborDaemon } from '../../../server/dist/index.js'
import { runWorkbench } from '../../../cli/dist/cmd-daemon/index.js'
import { connectRpcClient } from '../../../cli/dist/rpc-client/index.js'

export const test = base.extend<{ offlineAgent: boolean; seed?: { prepare(home: string): Promise<void> }; listTasks: () => Promise<TaskRecord[]> }>({
  offlineAgent: [false, { option: true }],
  seed: undefined,
  listTasks: async ({ page, offlineAgent, seed }, use) => {
    const home = await mkdtemp(join(tmpdir(), 'hb-p-'))
    const env = process.env
    const harborHome = join(home, '.harbor')
    process.env = {
      ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('HARBOR_'))),
      HOME: home, USERPROFILE: home, HARBOR_HOME: harborHome, HARBOR_WEB_PORT: '0'
    }
    try {
      if (offlineAgent) {
        await writeTrustedSingleFilePlugin(join(harborHome, 'config', 'agents'), 'delegation-fixture.mjs', delegationFixturePlugin)
      }
      await seed?.prepare(harborHome)
      const daemon = await startHarborDaemon({ harborHome, wsHost: '127.0.0.1', wsPort: 0, nodeLoopbackOnly: true })
      try {
        const client = await connectRpcClient({ harborHome, autoStart: false })
        if (!client.ok) throw Error(client.error.message)
        const rpc = client.value
        try {
          let launch = ''
          const result = await runWorkbench(
            { harborHome, flags: {}, json: false, positionals: [] },
            async url => { launch = url }
          )
          if (result.exitCode || !launch) throw Error('Workbench launch failed. Run pnpm build:full first.')
          await page.goto(launch)
          await use(async () => {
            const list = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
            if (!list.ok) throw Error(list.error.message)
            return list.value
          })
        } finally {
          await rpc.close()
        }
      } finally {
        await daemon.shutdown()
      }
    } finally {
      process.env = env
      await rm(home, { recursive: true, force: true })
    }
  }
})
