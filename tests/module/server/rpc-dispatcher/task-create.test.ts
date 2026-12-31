import { expect, it } from 'vitest'
import { RPC_METHOD, type TaskRecord } from '@harbor/contracts'
import { withTestHosts } from '../../../harnesses/daemon-harness.js'

it('returns the persisted task identity and keeps the same single record across a daemon restart', async () => {
  await withTestHosts('hb-tc-', async (home, boot) => {
    const host = await boot(home)
    const fields = { title: '核对发布清单', tags: ['release'] }
    const created = await host.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, { action: 'create', fields })
    expect(created).toMatchObject({ ...fields, id: expect.stringMatching(/\S/), status: 'todo' })
    await host.close()

    const restarted = await boot(home)
    const rows = await restarted.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
    expect(rows).toEqual([expect.objectContaining({ ...fields, id: created.id, status: 'todo' })])
  })
})
