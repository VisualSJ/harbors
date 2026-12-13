import type { SessionRecord, WorkspaceId } from '@harbor/contracts'

// Older endpoints wrap records in {session}, newer ones may return the record itself.
// Validate the shared v1 fields before either store can bind a view to the reply.
export function sessionFromReply(raw: unknown, workspaceId?: WorkspaceId): SessionRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const value = 'session' in raw ? raw.session : raw
  if (!value || typeof value !== 'object') return null
  const s = value as Partial<SessionRecord>
  if (typeof s.sessionId !== 'string' || !s.sessionId.trim() ||
      typeof s.workspaceId !== 'string' || !s.workspaceId.trim() ||
      (workspaceId !== undefined && s.workspaceId !== workspaceId) ||
      typeof s.title !== 'string' || typeof s.cwd !== 'string' ||
      (s.agentMode !== 'structured' && s.agentMode !== 'pty' && s.agentMode !== 'none') ||
      typeof s.status !== 'string' || !Number.isFinite(s.createdAtMs) || !Number.isFinite(s.updatedAtMs)) return null
  return s as SessionRecord
}
