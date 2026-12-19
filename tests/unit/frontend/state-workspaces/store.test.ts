import { ok } from '@harbor/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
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
