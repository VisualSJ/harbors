import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentRegistry } from '../../../../agent-adapters/index.js'
import {
  ADAPTER_API_VERSION,
  HARBOR_VERSION,
  ok,
  type AgentEvent,
  type IAgentAdapter,
  type IStructuredAgentSession
} from '@harbor/contracts'
import {
  createAgentSupervisor,
  createEventBus,
  createSessionService,
  createSqliteStorage
} from '../../../../core/index.js'
import { createPtyRuntime } from '../../../../pty/index.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

interface ControlledTurn {
  readonly prompt: string
  waitForInput(): void
  finish(reply: string): void
  fail(errorMessage: string): void
}

function createControlledResumableAdapter(input: {
  readonly kind: string
  readonly version: string
  readonly tag: string
  readonly onDispose?: () => void
}) {
  const spawns: Array<{ readonly sessionId: string; readonly resumedFrom?: string }> = []
  const activeTurns = new Map<string, ControlledTurn>()
  const interruptedSessions: string[] = []
  const emittedReplies: Array<{ readonly sessionId: string; readonly text: string }> = []

  const adapter: IAgentAdapter = {
    kind: input.kind,
    supportsStructured: true,
    manifest: {
      kind: input.kind,
      displayName: `Controlled ${input.tag}`,
      version: input.version,
      adapterApiVersion: ADAPTER_API_VERSION,
      description: `Controlled test adapter ${input.tag}`,
      defaultCommand: 'sh',
      supportsStructured: true,
      supportsPty: false,
      supportsResume: true,
      supportsInterrupt: true,
      supportsQuota: true,
      quotaMode: 'passive',
      attachmentCapabilities: { images: true, files: true },
      source: 'plugin'
    },
    dispose: () => {
      input.onDispose?.()
    },
    async spawnStructured(options) {
      spawns.push({
        sessionId: options.sessionId,
        resumedFrom: options.resumeExternalSessionId
      })
      const listeners = new Set<(ev: AgentEvent) => void>()
      const emit = (ev: AgentEvent) => {
        for (const l of listeners) l(ev)
      }
      let turnCounter = 0

      const session: IStructuredAgentSession = {
        sessionId: options.sessionId,
        agentKind: input.kind,
        onEvent(listener) {
          listeners.add(listener)
          if (!options.resumeExternalSessionId) {
            listener({
              type: 'agent.session_bound',
              externalSessionId: `ext_${options.sessionId}`,
              resumable: true
            })
          }
          listener({
            type: 'commands.updated',
            commands: [
              {
                name: `cmd-${input.tag}`,
                trigger: '/',
                kind: 'command',
                description: `Command from ${input.tag}`,
                source: 'protocol'
              }
            ]
          })
          listener({
            type: 'quota.updated',
            snapshot: {
              agentKind: input.kind,
              displayName: `Controlled ${input.tag}`,
              source: 'passive',
              supportsActiveRefresh: false,
              status: 'available',
              windows: [
                {
                  id: 'w1',
                  label: '5h',
                  remainingPercent: input.tag === 'v1' ? 42 : 88,
                  usedPercent: input.tag === 'v1' ? 58 : 12,
                  state: 'ok'
                }
              ],
              updatedAtMs: Date.now()
            }
          })
          return () => {
            listeners.delete(listener)
          }
        },
        async sendTurn(content, sendOpts) {
          if (sendOpts?.interrupt && !content.trim()) {
            interruptedSessions.push(options.sessionId)
            const cur = activeTurns.get(options.sessionId)
            activeTurns.delete(options.sessionId)
            if (cur) {
              emit({ type: 'turn.finished', turnId: `${input.tag}-t-${turnCounter}`, outcome: 'interrupted' })
              emit({ type: 'session.status', status: 'idle' })
            }
            return ok(undefined)
          }
          turnCounter += 1
          const turnId = `${input.tag}-t-${turnCounter}`
          emit({ type: 'turn.started', turnId, userPrompt: content })
          emit({ type: 'session.status', status: 'running' })
          if (content.startsWith('auto:')) {
            const reply = `${input.tag}:${content}`
            emittedReplies.push({ sessionId: options.sessionId, text: reply })
            emit({
              type: 'message.delta',
              turnId,
              messageId: `${turnId}-m`,
              role: 'assistant',
              delta: reply
            })
            emit({ type: 'turn.finished', turnId, outcome: 'completed' })
            emit({ type: 'session.status', status: 'idle' })
            return ok(undefined)
          }
          activeTurns.set(options.sessionId, {
            prompt: content,
            waitForInput() { emit({ type: 'session.status', status: 'waiting_input' }) },
            finish(replyText: string) {
              activeTurns.delete(options.sessionId)
              const full = `${input.tag}:${replyText}`
              emittedReplies.push({ sessionId: options.sessionId, text: full })
              emit({
                type: 'message.delta',
                turnId,
                messageId: `${turnId}-m`,
                role: 'assistant',
                delta: full
              })
              emit({ type: 'turn.finished', turnId, outcome: 'completed' })
              emit({ type: 'session.status', status: 'idle' })
            },
            fail(errorMessage: string) {
              activeTurns.delete(options.sessionId)
              emit({
                type: 'turn.finished',
                turnId,
                outcome: 'failed',
                errorMessage
              })
            }
          })
          return ok(undefined)
        },
        async resolveApproval() {
          return ok(undefined)
        },
        async stop() {
          activeTurns.delete(options.sessionId)
          return ok(undefined)
        }
      }

      return ok(session)
    }
  }

  return { adapter, spawns, activeTurns, interruptedSessions, emittedReplies }
}

describe('ADR-0023 Graceful Drain: 3-state session handover, refcounted dispose() & snapshot preservation', () => {
  it.each(['running', 'waiting_input'] as const)('hibernates idle sessions and drains %s on the old adapter until turn completion', async status => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'hb-drain-'))
    tempDirs.push(workDir)

    const storage = createSqliteStorage(':memory:')
    const eventBus = createEventBus()
    const ptyRuntime = createPtyRuntime()
    const agentRegistry = createAgentRegistry()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    const v1Disposed = vi.fn()
    const v2Disposed = vi.fn()
    const v1 = createControlledResumableAdapter({
      kind: 'drain-agent',
      version: '1.0.0',
      tag: 'v1',
      onDispose: v1Disposed
    })
    const v2 = createControlledResumableAdapter({
      kind: 'drain-agent',
      version: '2.0.0',
      tag: 'v2',
      onDispose: v2Disposed
    })
    agentRegistry.register(v1.adapter)

    const supervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime,
      agentRegistry
    })
    sessionService.registerRuntime({
      kind: 'structured',
      isLive: supervisor.hasLiveSession,
      supportsResume: supervisor.supportsResume,
      supportsInterrupt: supervisor.supportsInterrupt,
      supportsConfigure: supervisor.supportsConfigure,
      attachmentCapabilities: (kind) =>
        agentRegistry.getAdapter(kind)?.manifest.attachmentCapabilities,
      hibernate: (id) => supervisor.hibernate(id),
      stop: (id) => supervisor.stop(id)
    })

    try {
      // 1. Create sIdle (online idle) and sRunning (in-flight running turn) on v1
      const createdIdle = await supervisor.createStructuredAgent({
        workspaceId: 'ws_1',
        cwd: workDir,
        kind: 'drain-agent',
        title: 'Idle Session'
      })
      expect(createdIdle.ok).toBe(true)
      if (!createdIdle.ok) return
      const idleId = createdIdle.value.sessionId
      expect(supervisor.hasLiveSession(idleId)).toBe(true)
      expect(sessionService.getSession(idleId)?.status).toBe('idle')

      const createdRunning = await supervisor.createStructuredAgent({
        workspaceId: 'ws_1',
        cwd: workDir,
        kind: 'drain-agent',
        title: 'Running Session',
        initialPrompt: 'hold-turn-1'
      })
      expect(createdRunning.ok).toBe(true)
      if (!createdRunning.ok) return
      const runningId = createdRunning.value.sessionId
      expect(sessionService.getSession(runningId)?.status).toBe('running')
      expect(v1.activeTurns.has(runningId)).toBe(true)

      // Verify v1 passive quota & protocol commands were cached
      const quotaBefore = await supervisor.queryQuotas!({ agentKind: 'drain-agent' })
      expect(quotaBefore[0]?.windows[0]?.remainingPercent).toBe(42)

      if (status === 'waiting_input') v1.activeTurns.get(runningId)!.waitForInput()
      // 2. Hot-update `drain-agent` from v1 -> v2!
      agentRegistry.register(v2.adapter)

      // Quota cache for `drain-agent` was cleared immediately on adapter change
      const quotaAfterClear = await supervisor.queryQuotas!({ agentKind: 'drain-agent' })
      expect(quotaAfterClear[0]?.windows).toEqual([])

      // sIdle immediately silent-hibernates (`dormant`, no longer live)!
      await vi.waitFor(() => {
        expect(supervisor.hasLiveSession(idleId)).toBe(false)
        expect(sessionService.getSession(idleId)?.status).toBe('dormant')
      })

      // The live turn retains v1 even while waiting for user input.
      expect(supervisor.hasLiveSession(runningId)).toBe(true)
      expect(sessionService.getSession(runningId)?.status).toBe(status)
      expect(v1Disposed).not.toHaveBeenCalled()

      // Sending a new turn on sIdle seamlessly wakes it up on v2!
      const wakeRes = await supervisor.sendTurn(idleId, 'auto:hello-from-woken-idle')
      expect(wakeRes.ok).toBe(true)
      expect(v2.spawns).toContainEqual({
        sessionId: idleId,
        resumedFrom: `ext_${idleId}`
      })
      expect(v2.emittedReplies).toContainEqual({
        sessionId: idleId,
        text: 'v2:auto:hello-from-woken-idle'
      })

      // 3. Now finish sRunning's in-flight v1 turn -> sRunning completes cleanly, then auto-hibernates & triggers v1.dispose()!
      v1.activeTurns.get(runningId)!.finish('completed-v1-turn')
      expect(v1.emittedReplies).toContainEqual({
        sessionId: runningId,
        text: 'v1:completed-v1-turn'
      })

      await vi.waitFor(() => {
        expect(supervisor.hasLiveSession(runningId)).toBe(false)
        expect(sessionService.getSession(runningId)?.status).toBe('dormant')
        expect(v1Disposed).toHaveBeenCalledTimes(1)
      })
      expect(v2Disposed).not.toHaveBeenCalled()

      // Next message on sRunning now wakes seamlessly on v2!
      const nextTurnRes = await supervisor.sendTurn(runningId, 'auto:second-turn-on-v2')
      expect(nextTurnRes.ok).toBe(true)
      expect(v2.spawns).toContainEqual({
        sessionId: runningId,
        resumedFrom: `ext_${runningId}`
      })
      expect(v2.emittedReplies).toContainEqual({
        sessionId: runningId,
        text: 'v2:auto:second-turn-on-v2'
      })
    } finally {
      await supervisor.dispose()
      sessionService.dispose()
      await ptyRuntime.dispose()
      storage.close()
    }
  })

  it('preserves active handle supportsInterrupt & supportsResume snapshot when an external plugin is uninstalled mid-turn', async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'hb-unload-snap-'))
    tempDirs.push(workDir)

    const storage = createSqliteStorage(':memory:')
    const eventBus = createEventBus()
    const ptyRuntime = createPtyRuntime()
    const agentRegistry = createAgentRegistry()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    const disposed = vi.fn()
    const plugin = createControlledResumableAdapter({
      kind: 'ephemeral-plugin',
      version: HARBOR_VERSION,
      tag: 'v1',
      onDispose: disposed
    })
    agentRegistry.register(plugin.adapter)

    const supervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime,
      agentRegistry
    })
    sessionService.registerRuntime({
      kind: 'structured',
      isLive: supervisor.hasLiveSession,
      supportsResume: supervisor.supportsResume,
      supportsInterrupt: supervisor.supportsInterrupt,
      supportsConfigure: supervisor.supportsConfigure,
      hibernate: (id) => supervisor.hibernate(id),
      stop: (id) => supervisor.stop(id)
    })

    try {
      const created = await supervisor.createStructuredAgent({
        workspaceId: 'ws_1',
        cwd: workDir,
        kind: 'ephemeral-plugin',
        initialPrompt: 'long-running-task'
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const sid = created.value.sessionId
      expect(sessionService.getSession(sid)?.status).toBe('running')

      // Uninstall `ephemeral-plugin` WHILE `sid` is mid-turn!
      expect(agentRegistry.unregister('ephemeral-plugin')).toBe(true)
      expect(agentRegistry.getAdapter('ephemeral-plugin')).toBeUndefined()
      expect(disposed).not.toHaveBeenCalled()

      // Active handle snapshot preserves interrupt capability even though adapter is gone from registry!
      expect(supervisor.supportsInterrupt('ephemeral-plugin', sid)).toBe(true)
      expect(sessionService.getSession(sid)?.capabilities).toContain('interrupt')

      const interruptRes = await supervisor.sendTurn(sid, '', { interrupt: true })
      expect(interruptRes.ok).toBe(true)
      expect(plugin.interruptedSessions).toEqual([sid])

      // Reaching idle after interrupt triggers automatic drain hibernate & disposes the uninstalled adapter!
      await vi.waitFor(() => {
        expect(supervisor.hasLiveSession(sid)).toBe(false)
        expect(sessionService.getSession(sid)?.status).toBe('dormant')
        expect(disposed).toHaveBeenCalledTimes(1)
      })
      // Resumable metadata is preserved in SQLite so re-installing the plugin later allows resuming!
      expect(sessionService.getSession(sid)?.resumable).toBe(true)
      expect(sessionService.getSession(sid)?.externalSessionId).toBe(`ext_${sid}`)
    } finally {
      await supervisor.dispose()
      sessionService.dispose()
      await ptyRuntime.dispose()
      storage.close()
    }
  })

  it('P1-2: preserves status === "error" when a draining in-flight turn fails while still recycling old handle & disposing old adapter', async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'hb-drain-err-'))
    tempDirs.push(workDir)

    const storage = createSqliteStorage(':memory:')
    const eventBus = createEventBus()
    const ptyRuntime = createPtyRuntime()
    const agentRegistry = createAgentRegistry()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    const v1Disposed = vi.fn()
    const v1 = createControlledResumableAdapter({
      kind: 'err-drain-agent',
      version: '1.0.0',
      tag: 'v1',
      onDispose: v1Disposed
    })
    const v2 = createControlledResumableAdapter({
      kind: 'err-drain-agent',
      version: '2.0.0',
      tag: 'v2'
    })
    agentRegistry.register(v1.adapter)

    const supervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime,
      agentRegistry
    })
    sessionService.registerRuntime({
      kind: 'structured',
      isLive: supervisor.hasLiveSession,
      supportsResume: supervisor.supportsResume,
      supportsInterrupt: supervisor.supportsInterrupt,
      supportsConfigure: supervisor.supportsConfigure,
      hibernate: (id) => supervisor.hibernate(id),
      stop: (id) => supervisor.stop(id)
    })

    try {
      const created = await supervisor.createStructuredAgent({
        workspaceId: 'ws_1',
        cwd: workDir,
        kind: 'err-drain-agent',
        initialPrompt: 'will-fail-turn'
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const sid = created.value.sessionId
      expect(sessionService.getSession(sid)?.status).toBe('running')

      // Hot-update v1 -> v2 while Turn 1 is running
      agentRegistry.register(v2.adapter)
      expect(v1Disposed).not.toHaveBeenCalled()

      // Turn 1 ends with outcome: 'failed' -> session MUST remain `status === 'error'` (NOT overwritten with `dormant`),
      // while the stale v1 handle is reclaimed and v1.dispose() is called!
      v1.activeTurns.get(sid)!.fail('upstream network failure')

      await vi.waitFor(() => {
        expect(supervisor.hasLiveSession(sid)).toBe(false)
        expect(v1Disposed).toHaveBeenCalledTimes(1)
      })
      expect(sessionService.getSession(sid)?.status).toBe('error')

      // Subsequent retry/follow-up turn wakes cleanly onto v2!
      const retryTurn = await supervisor.sendTurn(sid, 'auto:recover-on-v2')
      expect(retryTurn.ok).toBe(true)
      expect(v2.spawns).toContainEqual({
        sessionId: sid,
        resumedFrom: `ext_${sid}`
      })
      expect(v2.emittedReplies).toContainEqual({
        sessionId: sid,
        text: 'v2:auto:recover-on-v2'
      })
    } finally {
      await supervisor.dispose()
      sessionService.dispose()
      await ptyRuntime.dispose()
      storage.close()
    }
  })

  it('P1-2: seamlessly hands over queued work (hasQueuedWork) to v2 at Turn 1 -> Turn 2 boundary without hibernating unrelated adapters', async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'hb-drain-queue-'))
    tempDirs.push(workDir)

    const storage = createSqliteStorage(':memory:')
    const eventBus = createEventBus()
    const ptyRuntime = createPtyRuntime()
    const agentRegistry = createAgentRegistry()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    const v1Disposed = vi.fn()
    const v1 = createControlledResumableAdapter({
      kind: 'queued-agent',
      version: '1.0.0',
      tag: 'v1',
      onDispose: v1Disposed
    })
    const v2 = createControlledResumableAdapter({
      kind: 'queued-agent',
      version: '2.0.0',
      tag: 'v2'
    })
    const unrelatedA = createControlledResumableAdapter({
      kind: 'unrelated-agent-a',
      version: '1.0.0',
      tag: 'a1'
    })
    agentRegistry.register(v1.adapter)
    agentRegistry.register(unrelatedA.adapter)

    const queuedSessions = new Set<string>()
    const supervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime,
      agentRegistry,
      hasQueuedWork: (sessionId) => queuedSessions.has(sessionId)
    })
    sessionService.registerRuntime({
      kind: 'structured',
      isLive: supervisor.hasLiveSession,
      supportsResume: supervisor.supportsResume,
      supportsInterrupt: supervisor.supportsInterrupt,
      supportsConfigure: supervisor.supportsConfigure,
      hibernate: (id) => supervisor.hibernate(id),
      stop: (id) => supervisor.stop(id)
    })

    try {
      const createdUnrelated = await supervisor.createStructuredAgent({
        workspaceId: 'ws_1',
        cwd: workDir,
        kind: 'unrelated-agent-a'
      })
      expect(createdUnrelated.ok).toBe(true)
      if (!createdUnrelated.ok) return
      const unrelatedId = createdUnrelated.value.sessionId

      const created = await supervisor.createStructuredAgent({
        workspaceId: 'ws_1',
        cwd: workDir,
        kind: 'queued-agent',
        initialPrompt: 'turn-1-on-v1'
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const sid = created.value.sessionId

      // Enqueue Turn 2 while Turn 1 is still running, and hot-update `queued-agent` v1 -> v2!
      queuedSessions.add(sid)
      agentRegistry.register(v2.adapter)

      // Unrelated plugin A's online idle session remains online and untouched!
      expect(supervisor.hasLiveSession(unrelatedId)).toBe(true)
      expect(sessionService.getSession(unrelatedId)?.status).toBe('idle')

      // Finish Turn 1 on v1 while `hasQueuedWork(sid)` is true -> `drainHandleIfIdle` defers to queue runner
      v1.activeTurns.get(sid)!.finish('done-turn-1')
      expect(v1.emittedReplies).toContainEqual({
        sessionId: sid,
        text: 'v1:done-turn-1'
      })

      // Queue runner dispatches Turn 2 -> `ensureLiveHandle` stops draining v1 handle inside runtime lock and runs Turn 2 on v2!
      queuedSessions.delete(sid)
      const turn2Res = await supervisor.sendTurn(sid, 'auto:queued-turn-2')
      expect(turn2Res.ok).toBe(true)

      expect(v1Disposed).toHaveBeenCalledTimes(1)
      expect(v2.spawns).toContainEqual({
        sessionId: sid,
        resumedFrom: `ext_${sid}`
      })
      expect(v2.emittedReplies).toContainEqual({
        sessionId: sid,
        text: 'v2:auto:queued-turn-2'
      })
      // Unrelated plugin A session STILL online idle!
      expect(supervisor.hasLiveSession(unrelatedId)).toBe(true)
      expect(sessionService.getSession(unrelatedId)?.status).toBe('idle')
    } finally {
      await supervisor.dispose()
      sessionService.dispose()
      await ptyRuntime.dispose()
      storage.close()
    }
  })

  it('does not trigger a setImmediate infinite stop() spin loop when liveSession.stop() fails or throws on a draining handle', async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'hb-drain-stop-err-'))
    tempDirs.push(workDir)

    const storage = createSqliteStorage(':memory:')
    const eventBus = createEventBus()
    const ptyRuntime = createPtyRuntime()
    const agentRegistry = createAgentRegistry()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    let stopCalls = 0
    let failStop = true
    const flakyV1: IAgentAdapter = {
      kind: 'flaky-stop-agent',
      supportsStructured: true,
      manifest: {
        kind: 'flaky-stop-agent',
        displayName: 'Flaky Stop v1',
        version: '1.0.0',
        adapterApiVersion: ADAPTER_API_VERSION,
        description: 'Throws on first stop()',
        defaultCommand: 'sh',
        supportsStructured: true,
        supportsPty: false,
        supportsResume: true,
        supportsInterrupt: true,
        source: 'plugin'
      },
      async spawnStructured(options) {
        const session: IStructuredAgentSession = {
          sessionId: options.sessionId,
          agentKind: 'flaky-stop-agent',
          onEvent(listener) {
            listener({
              type: 'agent.session_bound',
              externalSessionId: `ext_${options.sessionId}`,
              resumable: true
            })
            return () => {}
          },
          async sendTurn() {
            return ok(undefined)
          },
          async resolveApproval() {
            return ok(undefined)
          },
          async stop() {
            stopCalls += 1
            if (failStop) {
              throw new Error('simulated transient stop failure')
            }
            return ok(undefined)
          }
        }
        return ok(session)
      }
    }

    const v2 = createControlledResumableAdapter({
      kind: 'flaky-stop-agent',
      version: '2.0.0',
      tag: 'v2'
    })
    agentRegistry.register(flakyV1)

    const supervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime,
      agentRegistry
    })
    sessionService.registerRuntime({
      kind: 'structured',
      isLive: supervisor.hasLiveSession,
      supportsResume: supervisor.supportsResume,
      supportsInterrupt: supervisor.supportsInterrupt,
      supportsConfigure: supervisor.supportsConfigure,
      hibernate: (id) => supervisor.hibernate(id),
      stop: (id) => supervisor.stop(id)
    })

    try {
      const created = await supervisor.createStructuredAgent({
        workspaceId: 'ws_1',
        cwd: workDir,
        kind: 'flaky-stop-agent'
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return

      // Hot-update triggers drainHandleIfIdle -> stopHandle throws once, must NOT spin infinitely via setImmediate!
      agentRegistry.register(v2.adapter)
      await vi.waitFor(() => expect(stopCalls).toBe(1))
      // Cross the immediate queue where a failed drain used to reschedule itself.
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(stopCalls).toBe(1)

      // Allow clean stop during teardown
      failStop = false
    } finally {
      failStop = false
      await supervisor.dispose()
      sessionService.dispose()
      await ptyRuntime.dispose()
      storage.close()
    }
  })
})
