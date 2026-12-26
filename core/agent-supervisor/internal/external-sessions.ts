import { randomUUID } from 'node:crypto'
import {
  createHarborError,
  defaultAttachmentCapabilities,
  err,
  ok,
  type ExternalAgentSessionSummary,
  type IAgentRegistry,
  type IProcessHostClient,
  type Result,
  type SessionId,
  type SessionRecord
} from '@harbor/contracts'
import type { ISessionService } from '../../session/index.js'
import type { AgentEventBridge } from './event-bridge.js'
import type { RuntimeRegistry } from './runtime-registry.js'
import {
  buildSessionEnv,
  type ImportExternalSessionInput,
  type ListExternalSessionsInput
} from './types.js'

export interface ExternalSessionsDeps {
  readonly attachmentDir?: (sessionId: SessionId) => string
  readonly harborHome?: string
  readonly harborBinDir?: string
  readonly sessionService: ISessionService
  readonly agentRegistry: IAgentRegistry
  readonly processHost?: IProcessHostClient
  readonly registry: RuntimeRegistry
  readonly eventBridge: AgentEventBridge
  readonly pendingCreations: Set<SessionId>
  readonly acquireAdapterRef?: (adapter: import('@harbor/contracts').IAgentAdapter) => () => void
  readonly isDisposed: () => boolean
}

export function createExternalSessionManager(deps: ExternalSessionsDeps) {
  const { sessionService, agentRegistry, processHost, registry, eventBridge, pendingCreations, isDisposed } =
    deps
  const pendingImports = new Set<string>()

  async function listExternalSessions(
    input: ListExternalSessionsInput
  ): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
    if (!input.workspaceId || !input.cwd) {
      return err(createHarborError('INVALID_ARGUMENT', 'workspaceId and cwd are required'))
    }

    const alreadyTrackedIds = new Set(
      sessionService
        .listSessions(input.workspaceId)
        .flatMap(s => [
          JSON.stringify([s.agentKind, s.externalSessionId]),
          ...(s.launch?.agentThreads ?? []).map(thread => JSON.stringify([thread.kind, thread.externalSessionId]))
        ])
    )

    const kindsToQuery = input.kind ? [input.kind] : [...agentRegistry.listKinds()]
    const discovered: ExternalAgentSessionSummary[] = []

    await Promise.all(
      kindsToQuery.map(async (kind) => {
        const adapter = agentRegistry.getAdapter(kind)
        if (!adapter?.listExternalSessions || !registry.supportsResume(kind)) return
        const res = await adapter.listExternalSessions({ cwd: input.cwd }).catch(() => null)
        if (!res || !res.ok) return
        for (const item of res.value) {
          if (!alreadyTrackedIds.has(JSON.stringify([kind, item.externalSessionId]))) {
            discovered.push(item)
          }
        }
      })
    )

    discovered.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
    return ok(discovered)
  }

  async function importExternalSession(
    input: ImportExternalSessionInput
  ): Promise<Result<SessionRecord>> {
    const extId = input.externalSessionId.trim()
    if (!input.workspaceId || !input.cwd || !input.kind || !extId) {
      return err(
        createHarborError(
          'INVALID_ARGUMENT',
          'workspaceId, cwd, kind, and externalSessionId are required'
        )
      )
    }

    const existing = sessionService
      .listSessions(input.workspaceId)
      .find((s) => s.agentKind === input.kind && s.externalSessionId === extId ||
        s.launch?.agentThreads?.some(thread => thread.kind === input.kind && thread.externalSessionId === extId))
    if (existing) {
      return existing.management === 'archived'
        ? err(createHarborError('CONFLICT', 'Restore the archived session before using it'))
        : ok(existing)
    }

    const adapter = agentRegistry.getAdapter(input.kind)
    if (!adapter || !registry.supportsResume(input.kind)) {
      return err(
        createHarborError(
          'NOT_FOUND',
          `Structured agent adapter not available for kind: ${input.kind}`
        )
      )
    }

    const sessionId: SessionId = `sess_${randomUUID()}`
    if (isDisposed() || !sessionService.canStartRuntime('agent', 'structured')) {
      return err(createHarborError('UNAVAILABLE', 'Structured runtime unavailable'))
    }
    const importKey = JSON.stringify([input.workspaceId, input.kind, extId])
    if (pendingImports.has(importKey)) {
      return err(createHarborError('CONFLICT', 'Session import already in progress'))
    }
    pendingImports.add(importKey)
    pendingCreations.add(sessionId)
    const spawnGeneration = agentRegistry.getGeneration?.(input.kind) ?? 1
    const releaseAdapterRef = deps.acquireAdapterRef?.(adapter)
    try {
      const spawned = await adapter.spawnStructured({
        attachmentDir: deps.attachmentDir?.(sessionId),
        sessionId,
        workspaceId: input.workspaceId,
        cwd: input.cwd,
        resumeExternalSessionId: extId,
        resumeMode: 'load',
        env: buildSessionEnv(
          sessionId,
          undefined,
          null,
          deps.harborHome,
          deps.harborBinDir,
          undefined,
          undefined
        ),
        processHost
      })

      if (!spawned.ok) {
        return spawned
      }

      const liveSession = spawned.value
      if (isDisposed()) {
        await liveSession.stop()
        return err(createHarborError('UNAVAILABLE', 'Supervisor disposed'))
      }
      const session = sessionService.createAgentSessionRecord({
        sessionId,
        workspaceId: input.workspaceId,
        cwd: input.cwd,
        title: input.title?.trim() || `${input.kind} (${extId.slice(0, 8)})`,
        agentMode: 'structured',
        agentKind: input.kind,
        attachmentCapabilities: defaultAttachmentCapabilities(
          input.kind,
          adapter.manifest.attachmentCapabilities
        ),
        status: 'idle',
        externalSessionId: extId,
        resumable: true
      })

      eventBridge.bindLiveSession(
        sessionId,
        liveSession,
        input.workspaceId,
        false,
        [],
        { adapter, generation: spawnGeneration }
      )
      sessionService.updateAgentState(sessionId, {})
      registry.refreshIdleTimer(sessionId)

      return ok(sessionService.getSession(sessionId) ?? session)
    } finally {
      releaseAdapterRef?.()
      pendingCreations.delete(sessionId)
      pendingImports.delete(importKey)
    }
  }

  return {
    listExternalSessions,
    importExternalSession
  }
}
