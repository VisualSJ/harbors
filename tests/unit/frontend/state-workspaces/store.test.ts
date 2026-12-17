import { createHarborError, createTrace, err, ok, RPC_METHOD } from '@harbor/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import { clientDiagnostics, sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useWorkspacesStore } from '../../../../frontend/state-workspaces/index.js'

afterEach(() => {
  vi.restoreAllMocks()
  useWorkspacesStore.getState().reset()
})

const workspace = {
  workspaceId: 'a', name: 'A', path: '/a', repoPath: '/a', branch: 'main',
  isMainWorktree: true, createdAtMs: 1
}

it('applies only the newest list and preserves creation and removal facts during initial loading', async () => {
  const created = { ...workspace, workspaceId: 'b' }
  vi.spyOn(sharedProtocolClient, 'call')
    .mockResolvedValueOnce(ok([]))
    .mockResolvedValueOnce(ok({ workspaces: [workspace] }))
  const { loadWorkspaces, applyWorkspaceEvent } = useWorkspacesStore.getState()
  const old = loadWorkspaces()
  const current = loadWorkspaces()
  applyWorkspaceEvent({ type: 'workspace.created', workspace: created })
  applyWorkspaceEvent({ type: 'workspace.removed', workspaceId: 'a' })
  expect(await old).toBe(false)
  expect(await current).toBe(true)
  expect(useWorkspacesStore.getState()).toMatchObject({
    workspaces: [created], activeWorkspaceId: 'b', loadingWorkspaces: false
  })
})

it('does not clear live projects on malformed lists or superseded connections', async () => {
  useWorkspacesStore.setState({ workspaces: [workspace] })
  vi.spyOn(sharedProtocolClient, 'call')
    .mockResolvedValueOnce(ok([null]))
    .mockResolvedValueOnce(ok([]))
  const { loadWorkspaces } = useWorkspacesStore.getState()
  expect(await loadWorkspaces()).toBe(false)
  const old = loadWorkspaces()
  const snapshot = sharedProtocolClient.getConnectionSnapshot()
  vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue({ ...snapshot })
  expect(await old).toBe(false)
  expect(useWorkspacesStore.getState()).toMatchObject({ workspaces: [workspace], loadingWorkspaces: false })
})

it('returns diff results and errors to callers without updating shared workspace state', async () => {
  const files = [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 0 }]
  const failure = err(createHarborError('NOT_FOUND', 'Workspace removed'))
  const rpc = vi.spyOn(sharedProtocolClient, 'call')
    .mockResolvedValueOnce(ok(files))
    .mockResolvedValueOnce(failure)
    .mockResolvedValueOnce(ok(null))
  useWorkspacesStore.setState({ error: 'Other workspace operation failed' })
  const snapshot = useWorkspacesStore.getState()
  expect(await snapshot.loadDiff('a')).toEqual(ok(files))
  expect(await snapshot.loadDiff('b')).toEqual(failure)
  expect(await snapshot.loadDiff('c')).toMatchObject({ ok: false })
  expect(rpc.mock.calls.map(([method, query]) => [method, query])).toEqual([
    [RPC_METHOD.WORKSPACE_DIFF, { workspaceId: 'a' }],
    [RPC_METHOD.WORKSPACE_DIFF, { workspaceId: 'b' }],
    [RPC_METHOD.WORKSPACE_DIFF, { workspaceId: 'c' }]
  ])
  expect(useWorkspacesStore.getState()).toBe(snapshot)
})

it('traces only a targeted query, dropping cancelled replies without recording file or patch text', async () => {
  const parent = createTrace()
  const abort = new AbortController()
  const files = [{ path: 'private.ts', status: 'modified', patch: 'secret edit', additions: 2, deletions: 0 }]
  const rpc = vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok(files))
  const { loadDiff } = useWorkspacesStore.getState()
  const pending = loadDiff('ws', parent, abort.signal)
  abort.abort()
  expect(await pending).toMatchObject({ error: { code: 'CANCELLED' } })
  expect(rpc.mock.calls[0]?.[3]).toMatchObject({
    parent: { traceId: parent.traceId, parentSpanId: parent.spanId }, signal: abort.signal, retry: true
  })
  expect(await loadDiff('ws', parent)).toEqual(ok(files))
  const rows = clientDiagnostics.read().records.filter(row => row.trace.traceId === parent.traceId)
  expect(rows.map(row => row.phase)).toEqual(['request', 'dropped', 'request', 'completed'])
  expect(JSON.stringify(rows)).not.toMatch(/private\.ts|secret edit/)
})
