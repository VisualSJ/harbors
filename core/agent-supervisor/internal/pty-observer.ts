import {
  createHarborError,
  err,
  ok,
  type AgentDetectionResult,
  type AgentEventEnvelope,
  type AgentHookPayload,
  type IAgentRegistry,
  type IPtyRuntime,
  type Result,
  type SessionId,
  type SessionRecord
} from '@harbor/contracts'
import type { ISessionService } from '../../session/index.js'
import type { AgentEventBridge } from './event-bridge.js'

export interface PtyObserverDeps {
  readonly sessionService: ISessionService
  readonly ptyRuntime: IPtyRuntime
  readonly agentRegistry: IAgentRegistry
  readonly eventBridge: AgentEventBridge
  readonly isDisposed: () => boolean
}

export function createPtyObserver(deps: PtyObserverDeps) {
  const { sessionService, ptyRuntime, agentRegistry, eventBridge, isDisposed } = deps

  function acceptsPtyInput(session: SessionRecord): boolean {
    return (
      !isDisposed() &&
      session.agentMode !== 'structured' &&
      session.runtimeKind !== 'structured' &&
      session.status !== 'exited' &&
      sessionService.acceptsRuntimeInput(session.sessionId)
    )
  }

  async function probePtySession(sessionId: SessionId): Promise<Result<AgentDetectionResult | null>> {
    const session = sessionService.getSession(sessionId)
    if (!session) {
      return err(createHarborError('NOT_FOUND', `Session not found: ${sessionId}`))
    }

    if (!acceptsPtyInput(session)) {
      return err(createHarborError('CONFLICT', 'PTY session is not active'))
    }
    const fgRes = await ptyRuntime.inspectForeground(sessionId)
    if (!fgRes.ok) return fgRes
    const latest = sessionService.getSession(sessionId)
    if (!latest || !acceptsPtyInput(latest)) {
      return err(createHarborError('CONFLICT', 'PTY session is no longer active'))
    }

    const detected = agentRegistry.detector.detectFromProcess(fgRes.value)
    if (!detected) {
      if (latest.sessionKind === 'terminal' && latest.agentKind) {
        sessionService.updateAgentState(sessionId, { agentMode: 'none', agentKind: null })
      }
      return ok(null)
    }

    if (!(latest.agentMode === 'pty' && latest.agentKind === detected.agentKind)) {
      const recorded = eventBridge.recordAndPublishEvent(session.sessionId, session.workspaceId, {
        type: 'agent.detected',
        agentKind: detected.agentKind,
        mode: 'pty',
        confidence: detected.confidence,
        detectedBy: detected.detectedBy
      })
      if (!recorded.ok) return recorded
    }

    return ok(detected)
  }

  function ingestHook(payload: AgentHookPayload): Result<readonly AgentEventEnvelope[]> {
    const session = sessionService.getSession(payload.sessionId)
    if (!session) {
      return err(createHarborError('NOT_FOUND', `Session not found: ${payload.sessionId}`))
    }

    if (!acceptsPtyInput(session)) {
      return err(createHarborError('CONFLICT', 'PTY session is not active'))
    }
    const events = agentRegistry.hookBridge.parseHook(payload)
    if (events.length === 0) {
      return ok([])
    }

    const hasDetectedEvent = events.some((event) => event.type === 'agent.detected')
    const detectedKind =
      !hasDetectedEvent && session.agentKind !== payload.agentKind ? payload.agentKind : undefined
    const envelopes: AgentEventEnvelope[] = []
    for (const event of events) {
      const recorded = eventBridge.recordAndPublishEvent(
        session.sessionId,
        session.workspaceId,
        event,
        {
          detectedKind: envelopes.length === 0 ? detectedKind : undefined
        }
      )
      if (!recorded.ok) return recorded
      if (recorded.value) envelopes.push(recorded.value)
    }

    return ok(envelopes)
  }

  return {
    probePtySession,
    ingestHook
  }
}
