import { resourceHost, type SessionLifecycleEvent } from '@harbor/contracts'
import { useAgentsStore } from '../../state-agents/index.js'
import { useTerminalsStore } from '../../state-terminals/index.js'

// Only reconcile after a complete, successful list for the current connection.
export function reconcileAgentSessions() {
  const records = useTerminalsStore.getState().sessions
  const ids = new Set(records.map(session => session.sessionId))
  const agents = useAgentsStore.getState()
  for (const id of Object.keys(agents.bySession)) {
    if (!resourceHost(id) && !ids.has(id)) agents.removeAgentSession(id)
  }
  agents.seedFromSessions(records)
}

// The session list owns lifecycle ordering. A rejected update must not reopen
// live history for an archived session or rebind an existing panel.
export function applySessionFact(event: SessionLifecycleEvent) {
  const accepted = useTerminalsStore.getState().applySessionEvent(event)
  const agents = useAgentsStore.getState()
  if (event.type === 'session.removed') agents.removeAgentSession(event.sessionId)
  else if (accepted) agents.seedFromSession(accepted)
  return accepted
}
