import { onTestFinished } from 'vitest'
import { createHarborError, err, ok } from '@harbor/contracts'
import type { AgentEventEnvelope, IAgentRegistry, IPtyRuntime, SessionId } from '@harbor/contracts'
import { createEventBus } from '../../../../core/event-bus/index.js'
import { createSqliteStorage } from '../../../../core/storage/index.js'
import { createSessionService } from '../../../../core/session/index.js'
import { createAgentSupervisor } from '../../../../core/agent-supervisor/index.js'

export function createTestStorage() {
  const storage = createSqliteStorage(':memory:')
  onTestFinished(() => storage.close())
  return storage
}

export function createPtyStub(): IPtyRuntime {
  const live = new Set<SessionId>()
  return {
    create: async ({ sessionId, cwd, cols, rows }) => {
      live.add(sessionId)
      return ok({
        sessionId,
        snapshotAnsi: '',
        seq: 1,
        cols,
        rows,
        fgPgid: 100,
        title: 'zsh',
        cwd
      })
    },
    attach: async () => err(createHarborError('NOT_FOUND', 'stub')),
    detach: () => {},
    write: () => ok(undefined),
    fencedWrite: () => ok(undefined),
    resize: () => ok(undefined),
    pause: () => ok(undefined),
    resume: () => ok(undefined),
    kill: async id => {
      live.delete(id)
      return ok(undefined)
    },
    inspectForeground: async () =>
      ok({
        pid: 4242,
        fgPgid: 4242,
        processName: 'claude',
        argv: ['claude', '--resume'],
        cwd: '/tmp/ws'
      }),
    listSessionIds: () => [...live],
    onData: () => () => {},
    onExit: () => () => {},
    dispose: async () => {}
  }
}

export function createAgentRegistryStub(): IAgentRegistry {
  return {
    getAdapter: () => undefined,
    listKinds: () => ['claude'],
    listManifests: () => [],
    catalog: async () => [],
    register: () => {},
    unregister: () => false,
    detector: {
      detectFromProcess: (snapshot) =>
        snapshot.processName === 'claude'
          ? { agentKind: 'claude', confidence: 0.95, detectedBy: 'process' }
          : null
    },
    hookBridge: {
      parseHook: (raw) => {
        if (raw.hookName === 'PreToolUse') {
          return [
            {
              type: 'session.status',
              status: 'running',
              reason: 'PreToolUse'
            },
            {
              type: 'approval.requested',
              requestId: 'req_1',
              action: 'shell',
              title: 'Run tests',
              detail: raw.payload
            }
          ]
        }
        return []
      }
    }
  }
}

type AgentListener = (event: AgentEventEnvelope['event']) => void

export function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

// Keep retired listeners callable to simulate messages already queued in the adapter.
export function createRuntimeFixture({ switching = false, defaults = undefined as import('@harbor/contracts').DefaultsStore | undefined, resume = true, idleMs = 0, exitOnSubscribe = false, supportsMode = false, storage = createTestStorage() } = {}) {
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  const callbacks: AgentListener[] = []
  const facts: string[] = []
  const calls: string[] = []
  const spawns: [string, string | undefined][] = []
  const prompts: string[] = []
  const controls = {
    unavailable: false,
    failSend: false,
    stopFailure: 'none' as 'none' | 'throw' | 'error',
    beforeStop: Promise.resolve(),
    beforeSpawn: Promise.resolve(),
    beforeApprove: Promise.resolve(),
    beforeSend: Promise.resolve()
  }
  eventBus.subscribe(e => { if (e.kind === 'session') facts.push(e.payload.type) })
  const agentRegistry: IAgentRegistry = {
    ...createAgentRegistryStub(),
    catalog: async () => ['fixture', 'second', 'third'].map(kind => ({
      kind, displayName: kind, description: '', defaultCommand: kind, source: 'builtin' as const,
      installed: true, supportsStructured: true, supportsPty: false, resolvedBinaryPath: null
    })),
    getAdapter: kind => ({
      kind,
      ...(switching && { safetyCapabilities: { enforce: true, supportedModes: ['default', 'plan'] as const } }),
      listModels: async () => [{ name: 'second', levels: ['high'] }],
      supportsStructured: true,
      manifest: {
        kind: 'fixture', displayName: 'fixture', description: 'offline', defaultCommand: 'fixture',
        supportsStructured: true, supportsPty: false, supportsResume: resume, source: 'builtin'
      },
      async spawnStructured({ sessionId, resumeExternalSessionId }) {
        spawns.push([kind, resumeExternalSessionId])
        calls.push('spawn')
        await controls.beforeSpawn
        if (controls.unavailable) return err(createHarborError('UNAVAILABLE', 'Missing CLI'))
        let emit: AgentListener
        return ok({
          sessionId, agentKind: kind,
          onEvent(listener) {
            callbacks.push(listener)
            emit = listener
            emit({ type: 'agent.session_bound', externalSessionId: switching ? 'native-' + kind : 'external-1', resumable: true })
            if (exitOnSubscribe) emit({ type: 'agent.exited', agentKind: 'fixture', exitCode: 0, confirmed: true })
            return () => { calls.push('unsubscribe') }
          },
          async sendTurn(content) {
            prompts.push(content)
            if (switching && !controls.failSend) {
              emit({ type: 'turn.started', turnId: 'same-id', userPrompt: content })
              emit({ type: 'turn.finished', turnId: 'same-id', outcome: 'completed' })
            }
            calls.push('send')
            await controls.beforeSend
            if (controls.failSend) return err(createHarborError('UNAVAILABLE', 'Offline failure'))
            return ok(undefined)
          },
          async resolveApproval(requestId, decision) {
            calls.push('approve')
            emit({ type: 'approval.resolved', requestId, decision, resolvedBy: 'user' })
            emit({ type: 'session.status', status: 'idle' })
            await controls.beforeApprove
            return ok(undefined)
          },
          ...(supportsMode
            ? {
                async setConfigOption(configId: string, value: string) {
                  if (configId !== 'mode') return err(createHarborError('INVALID_ARGUMENT', 'unsupported'))
                  const opts = [
                    {
                      id: 'mode',
                      name: 'Mode',
                      type: 'select' as const,
                      currentValue: value,
                      options: ['plan', 'default', 'accept-edits', 'auto', 'bypass'].map(v => ({ value: v, name: v }))
                    }
                  ]
                  emit?.({ type: 'config.updated', options: opts })
                  return ok(opts)
                }
              }
            : {}),
          async stop() {
            calls.push('stop')
            await controls.beforeStop
            if (controls.stopFailure === 'throw') throw new Error('stop failed')
            if (controls.stopFailure === 'error') return err(createHarborError('CONFLICT', 'stop failed'))
            emit({ type: 'agent.exited', agentKind: 'fixture', exitCode: 0, confirmed: true })
            return ok(undefined)
          }
        })
      }
    })
  }
  const supervisor = createAgentSupervisor({
    storage, eventBus, sessionService, ptyRuntime, agentRegistry, defaults, idleHibernateMs: idleMs
  })
  const unload = sessionService.registerRuntime({
    kind: 'structured',
    isLive: supervisor.hasLiveSession,
    refreshIdleTimer: supervisor.refreshIdleTimer,
    hasPending: supervisor.hasPendingCreations,
    supportsResume: supervisor.supportsResume,
    supportsInterrupt: supervisor.supportsInterrupt,
    supportsConfigure: supervisor.supportsConfigure,
    hibernate: supervisor.hibernate,
    stop: supervisor.stop
  })
  const params = { workspaceId: 'ws', cwd: '/tmp/ws', kind: 'fixture' }
  const start = async () => {
    const res = await supervisor.createStructuredAgent(params)
    if (!res.ok) throw new Error(res.error.message)
    return res.value.sessionId
  }
  return { spawns, prompts, storage, eventBus, sessionService, supervisor, callbacks, facts, calls, controls, start, unload, params }
}
