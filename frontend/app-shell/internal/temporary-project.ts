import { hostKey, resourceHost, isTemporaryOrigin, type SessionRecord, type WorkspaceInfo } from '@harbor/contracts'

export function temporaryGroup(id: string) {
  return hostKey(resourceHost(id), '__no_project__')
}

// Navigation needs a scope, but project pickers, defaults, terminals and
// Worker targets must only see registered workspaces.
export function temporaryProjects(sessions: readonly SessionRecord[], registered: ReadonlyMap<string, WorkspaceInfo>, name: string) {
  const scopes = new Map<string, WorkspaceInfo>()
  for (const s of sessions) {
    if (registered.has(s.workspaceId) || !isTemporaryOrigin(s)) continue
    scopes.set(s.workspaceId, {
      workspaceId: s.workspaceId, name, path: s.cwd, repoPath: s.cwd,
      branch: '', isMainWorktree: true, createdAtMs: s.createdAtMs
    })
  }
  return scopes
}
