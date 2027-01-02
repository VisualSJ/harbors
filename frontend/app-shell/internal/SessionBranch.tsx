import type { BotRecord, SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { useT } from '../../design-system/index.js'
import type { SessionFeature } from '../../plugin-api/index.js'
import { isBotOutboundOrChildWorker, resolveParentSessionId } from './app-shell-helpers.js'
import { ProjectSessionRow } from './ProjectSessionRow.js'
import { SessionGroupAction } from './SessionGroupAction.js'
import { SessionPicker, sessionsForPicker, type PickerState } from './SessionPicker.js'
import type { useSidebarOrder } from './sidebar-order.js'
import type { useSessionNavigation } from './session-navigation.js'

interface BranchProps {
  feature: SessionFeature
  id: string
  name: string
  sessions: readonly SessionRecord[]
  sessionsById: ReadonlyMap<string, SessionRecord>
  botsById: ReadonlyMap<string, BotRecord>
  workspacesById: ReadonlyMap<string, WorkspaceInfo>
  workers: ReadonlyMap<string, readonly SessionRecord[]>
  orphanParents: ReadonlyMap<string, string>
  localNodeId?: string
  reveal: number
  focusedId?: string
  nowMs: number
  hostLabel: (id: string) => string
  canMutate: (id: string) => boolean
  supports: (kind: 'structured' | 'pty') => boolean
  order: ReturnType<typeof useSidebarOrder>
  memory: PickerState
  busy: boolean
  run: (ids: readonly string[], action: 'archive' | 'delete') => void
  register?: (session: SessionRecord) => void
  inspect: (id: string) => void
  requestOpenSession: ReturnType<typeof useSessionNavigation>['requestOpenSession']
}

export function SessionBranch({
  feature, id, name, sessions, sessionsById, botsById, workspacesById, workers, orphanParents,
  localNodeId, reveal, focusedId, nowMs, hostLabel, canMutate, supports, order, memory,
  busy, run, register, inspect, requestOpenSession
}: BranchProps) {
  const t = useT()
  const bot = feature.delegation === 'nested'
  const rows = sessionsForPicker(sessions, feature, id, localNodeId)
  const focused = focusedId ? sessionsById.get(focusedId) : undefined
  const parent = focused && bot && isBotOutboundOrChildWorker(focused, id, localNodeId)
    ? resolveParentSessionId(focused, localNodeId) ?? orphanParents.get(focused.sessionId)
    : undefined
  const activeId = parent && sessionsById.has(parent) ? parent : focusedId
  return <SessionPicker {...rows} bot={bot} name={name} memory={memory}
    groupAction={(items, action) => (
      <SessionGroupAction rows={items} action={action} name={name}
        busy={busy} canMutate={canMutate} run={run} />
    )}
    localNodeId={localNodeId} pinnedIds={order.pins} activeId={activeId} reveal={reveal} nowMs={nowMs}
    childrenByParent={bot ? workers : undefined}
    render={session => {
      const kind = session.runtimeKind ?? (session.agentMode === 'structured' ? 'structured' : 'pty')
      return <ProjectSessionRow
        temporary={Boolean(register)}
        onRegister={register && canMutate(session.sessionId) ? () => register(session) : undefined}
        session={session} localNodeId={localNodeId} hostLabel={hostLabel}
        active={session.sessionId === activeId}
        workspaceName={workspacesById.get(session.workspaceId)?.name ?? t('tools.unavailableProject')}
        available={feature.children.includes(kind) && supports(kind)}
        nowMs={nowMs} sessionsById={sessionsById} botsById={botsById}
        childWorkers={bot ? workers.get(session.sessionId) : undefined}
        onSelect={sessionId => {
          if (!session.botId && session.createdByBotId && !workspacesById.has(session.workspaceId)) {
            inspect(sessionId)
            return
          }
          const result = requestOpenSession(sessionId, { mode: 'workspace', preferWorkspace: feature.delegation === 'separate' })
          if (result.status === 'unavailable') inspect(sessionId)
        }}
        pinned={order.isPinned(session.sessionId)} pinItem={order.pinItem(session.sessionId)}
        onArchive={!busy && canMutate(session.sessionId)
          ? () => run([session.sessionId], 'archive') : undefined}
        onInspect={inspect}
      />
    }} />
}
