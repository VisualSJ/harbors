import { createTaskSync } from './task-sync.js'
import { installAgentCli } from './install-cli.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createResources, normalizeResourceRoots, sharedSessionRoots } from './resources.js'
import { openNodeWorkbench, transferAttachmentChunk, type AttachmentUploadState } from './node-workbench.js'
import { nodeResources } from './node-resources.js'
import { createUncertainBackoff } from './remote-reconcile.js'
import { createNodes, type RemoteBrowserDispatcherBridge } from '../../nodes/index.js'
import { createPluginSlots } from './plugin-slots.js'
import { createAutostartManager } from './autostart.js'
import { createBotInstructionSyncController } from './bot-sync.js'
import { runReplyOnlyAdapterTurn } from './evolution-runner.js'
import { createBusinessControl, validateBusinessSelection } from './business-control.js'
import { createBusinessPlugins, remoteTaskLaunch } from './business-plugins.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createAgentPluginManager,
  readModelOptions,
  createAgentRegistry
} from '@harbor/agent-adapters'
import {
  defaultAttachmentCapabilities,
  hostKey,
  onHostId,
  PROTOCOL_VERSION,
  resolveDefaults,
  resourceHost,
  sanitizeLogArg,
  sanitizeLogLine,
  truncateUtf16Safe,
  type DaemonPidMetadata,
  type NodeDelegateResult,
  type NodeSnapshot
} from '@harbor/contracts'
import {
  createEvolutionService,
  manageBotTopicNote,
  reviewMemory,
  prepareRepair,
  hasRepairBackup,
  createWorkerService,
  builtInSessionTypes,
  createAgentSupervisor,
  latestTurn,
  effectiveTaskOwner,
  createEventBus,
  createSessionService,
  createSqliteStorage,
  createWorkspaceService,
  RuntimeDiagnostics,
  recoverWorkspaceRemovals
} from '@harbor/core'
import { createPtyRuntime } from '@harbor/pty'
import {
  createDefaultAuthzPort,
  createDeviceRegistry,
  createSecurityAuditLogger,
  ensurePrivateDir,
  loadOrCreateToken
} from '../../auth/index.js'
import {
  createInlineProcessHost,
  ensureProcessHost,
  readProcessHostPid,
  resolveProcessHostPaths
} from '../../process-host/index.js'
import { createRpcDispatcher } from '../../rpc-dispatcher/index.js'
import { startUnixTransport, type UnixTransportServer } from '../../transport-unix/index.js'
import { startWsTransport, type WsTransportServer } from '../../transport-ws/index.js'

export interface StartHarborDaemonOptions {
  readonly harborHome?: string
  readonly wsHost?: string
  readonly wsPort?: number
  readonly wsAllowedOrigins?: readonly string[]
  /** Isolated integration tests may restrict the secondary listener to loopback. */
  readonly nodeLoopbackOnly?: boolean
  readonly lanLoopbackOnly?: boolean
  readonly frontendDistDir?: string
  readonly pairWebBaseUrl?: string
  readonly lanTlsCertPath?: string
  readonly lanTlsKeyPath?: string
  readonly processHost?: 'external' | 'inline'
  readonly pluginImportModule?: (moduleUrl: string) => Promise<Record<string, unknown>>
  readonly workerWatchdog?: {
    readonly idleTimeoutMs?: number
    readonly automatedApprovalTimeoutMs?: number
  }
  readonly dormantWorkerArchiveMs?: number
}

export const DEFAULT_DORMANT_WORKER_ARCHIVE_MS = 24 * 60 * 60 * 1000

export interface HarborRuntimePaths {
  readonly harborHome: string
  readonly runDir: string
  readonly dataDir: string
  readonly logsDir: string
  readonly removalsDir: string
  readonly configDir: string
  readonly agentsConfigDir: string
  readonly worktreesDir: string
  readonly botsDir: string
  readonly binDir: string
  readonly socketPath: string
  readonly pidPath: string
  readonly tokenPath: string
  readonly dbPath: string
}

export interface HarborDaemonHandle {
  readonly metadata: DaemonPidMetadata
  readonly token: string
  readonly paths: HarborRuntimePaths
  shutdown(options?: { readonly stopProcessHost?: boolean }): Promise<void>
}

function resolveHarborHome(override?: string): string {
  const raw = override?.trim() || process.env.HARBOR_HOME?.trim()
  if (raw && raw.length > 0) {
    return resolve(raw)
  }
  return join(homedir(), '.harbor')
}

function resolveRuntimePaths(harborHome: string): HarborRuntimePaths {
  const root = resolve(harborHome)
  const runDir = join(root, 'run')
  const dataDir = join(root, 'data')
  const logsDir = join(dataDir, 'logs')
  const removalsDir = join(dataDir, 'removals')
  const configDir = join(root, 'config')
  const agentsConfigDir = join(configDir, 'agents')
  const worktreesDir = join(root, 'worktrees')
  const botsDir = join(root, 'bots')
  const binDir = join(root, 'bin')

  return {
    harborHome: root,
    runDir,
    dataDir,
    logsDir,
    removalsDir,
    configDir,
    agentsConfigDir,
    worktreesDir,
    botsDir,
    binDir,
    socketPath: join(runDir, 'daemon.sock'),
    pidPath: join(runDir, 'daemon.pid'),
    tokenPath: join(runDir, 'daemon.token'),
    dbPath: join(dataDir, 'state.db')
  }
}

function resolveWsPort(override?: number): number {
  if (override !== undefined) {
    if (!Number.isInteger(override) || override < 0 || override > 65535) {
      throw new Error(`Invalid wsPort "${String(override)}": expected integer 0..65535`)
    }
    return override
  }
  const envRaw = process.env.HARBOR_WS_PORT?.trim()
  if (envRaw && envRaw.length > 0) {
    if (!/^\d+$/.test(envRaw)) {
      throw new Error(`Invalid HARBOR_WS_PORT "${envRaw}": expected integer 0..65535`)
    }
    const parsed = Number.parseInt(envRaw, 10)
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
      return parsed
    }
    throw new Error(`Invalid HARBOR_WS_PORT "${envRaw}": expected integer 0..65535`)
  }
  return 4311
}

function resolveAllowedOrigins(override?: readonly string[]): readonly string[] {
  if (override !== undefined) {
    return override.map((origin) => origin.trim()).filter((origin) => origin.length > 0)
  }
  const envRaw = process.env.HARBOR_ALLOWED_ORIGINS?.trim()
  if (!envRaw) return []
  return envRaw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0)
}

async function writePidMetadataAtomic(
  runDir: string,
  pidPath: string,
  metadata: DaemonPidMetadata
): Promise<void> {
  const tempPath = join(runDir, `.pid-${randomBytes(6).toString('hex')}`)
  const content = `${JSON.stringify(metadata, null, 2)}\n`
  try {
    await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600)
    }
    await rename(tempPath, pidPath)
  } catch (cause) {
    await unlink(tempPath).catch(() => {})
    throw cause
  }
}

async function removeOwnPidFile(pidPath: string, bootId: string): Promise<void> {
  try {
    const raw = await readFile(pidPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<DaemonPidMetadata>
    if (parsed.bootId === bootId) {
      await unlink(pidPath).catch(() => {})
    }
  } catch {
    // Ignore if already removed or replaced
  }
}

async function installHarborCliShim(binDir: string): Promise<void> {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    process.env.HARBOR_CLI_ENTRY?.trim(),
    resolve(here, '../../../cli/dist/index.js'),
    resolve(here, '../../../../cli/dist/index.js')
  ].filter((item): item is string => Boolean(item && item.length > 0))

  const cliEntry = candidates.find((candidate) => existsSync(candidate))
  if (!cliEntry) {
    return
  }

  const shimPath = join(binDir, 'harbor')
  const escapedNode = process.execPath.replace(/"/g, '\\"')
  const escapedEntry = cliEntry.replace(/"/g, '\\"')
  const content = `#!/bin/sh\nexec "${escapedNode}" "${escapedEntry}" "$@"\n`
  await writeFile(shimPath, content, { encoding: 'utf8', mode: 0o755 })
  if (process.platform !== 'win32') {
    await chmod(shimPath, 0o755)
  }
}

export async function startHarborDaemon(
  options: StartHarborDaemonOptions = {}
): Promise<HarborDaemonHandle> {
  const harborHome = resolveHarborHome(options.harborHome)
  const paths = resolveRuntimePaths(harborHome)

  // Reject damaged or future selections before any service opens its live stores.
  validateBusinessSelection(paths.configDir)
  const dirsToPrepare = [
    paths.harborHome,
    paths.runDir,
    paths.dataDir,
    join(paths.dataDir, 'plugins'),
    paths.logsDir,
    paths.removalsDir,
    paths.configDir,
    paths.agentsConfigDir,
    paths.worktreesDir,
    paths.botsDir,
    paths.binDir
  ]
  for (const dir of dirsToPrepare) {
    const dirRes = await ensurePrivateDir(dir)
    if (!dirRes.ok) {
      throw new Error(`Failed to prepare directory ${dir}: ${dirRes.error.message}`)
    }
  }

  await installHarborCliShim(paths.binDir).catch(() => {})

  const tokenRes = await loadOrCreateToken(paths.tokenPath)
  if (!tokenRes.ok) {
    throw new Error(`Failed to prepare daemon token: ${tokenRes.error.message}`)
  }
  const token = tokenRes.value

  const storage = createSqliteStorage(paths.dbPath)
  try {
    await recoverWorkspaceRemovals({ storage, removalsDir: paths.removalsDir })
  } catch (error) {
    storage.close()
    throw error
  }
  const diagnostics = new RuntimeDiagnostics()
  const eventBus = createEventBus({ diagnostics })
  const processHostMode = options.processHost ?? 'inline'
  const processHost =
    processHostMode === 'external'
      ? await (async () => {
          const phRes = await ensureProcessHost({ runDir: paths.runDir, token })
          if (!phRes.ok) {
            storage.close()
            diagnostics.dispose()
            throw new Error(`Failed to start or connect process-host: ${phRes.error.message}`)
          }
          return phRes.value
        })()
      : createInlineProcessHost()

  const ptyRuntime = createPtyRuntime({ processHost })
  const agentRegistry = createAgentRegistry()
  // ADR-0023: Scan & activate hot-updated/installed Agent plugins BEFORE reattaching
  // process-host live sessions so `attachHostedSession` binds using the latest adapter code.
  const agentPluginManager = createAgentPluginManager({
    registry: agentRegistry,
    agentsDir: paths.agentsConfigDir,
    linksFilePath: join(paths.configDir, 'agent-links.json'),
    dataRootDir: join(paths.harborHome, 'data', 'plugins'),
    importModule: options.pluginImportModule,
    onLog(level, pluginId, message) {
      const safeId = sanitizeLogArg(pluginId)
      const safeMsg = sanitizeLogArg(message)
      const line = `[agent-plugin][${safeId}] ${safeMsg}`
      if (level === 'error') console.error(line)
      else if (level === 'warn') console.warn(line)
    }
  })
  const pluginLoadResult = await agentPluginManager.ensureFresh()
  for (const pluginErr of pluginLoadResult.errors) {
    process.stderr.write(
      `Harbor agent plugin warning (${sanitizeLogLine(pluginErr.file)}): ${sanitizeLogLine(pluginErr.message)}\n`
    )
  }
  let resolveAutomatedParent = (_parentId: string) => false
  let resolveWorkerWaitingApproval = (_workerId: string) => false
  let abortTimedOutWorker = (
    _workerId: string,
    _reason: 'timeout' | 'approval_timeout'
  ) => {}
  let botGeneration = 0
  let botEnabled = () => false
  const workers = createWorkerService(
    paths.dbPath,
    eventBus,
    true,
    id => {
      const start = storage.latestAgentEvent(id, 'turn.started')
      if (start?.event.type === 'turn.started') return { seq: start.seq, id: start.event.turnId }
    },
    (sessionId, seq, outcome) => {
      const q = storage.queues.get(sessionId)
      if (!q.items.length || q.paused) return false
      if (outcome === 'completed') return true
      if (outcome === 'interrupted') {
        const started = storage.latestAgentEvent(sessionId, 'turn.started', seq)
        return Boolean(started && q.insertSeq === started.seq)
      }
      return false
    },
    {
      enabled: () => botEnabled(),
      idleTimeoutMs: options.workerWatchdog?.idleTimeoutMs,
      automatedApprovalTimeoutMs: options.workerWatchdog?.automatedApprovalTimeoutMs,
      isAutomatedParent: (parentId) => resolveAutomatedParent(parentId),
      isWorkerWaitingApproval: (workerId) => resolveWorkerWaitingApproval(workerId),
      onTimeoutAbort: (d, reason) => abortTimedOutWorker(d.workerSessionId, reason)
    }
  )
  let onArchivedCleanup = (_session: import('@harbor/contracts').SessionRecord) => {}
  const sessionService = createSessionService({
    archiveBlocker(id) {
      if (agentSupervisor.pendingApprovalCount(id)) {
        return '请先处理会话中的待授权事项'
      }
      for (const side of sessionService.listSideSessions(id)) {
        if (agentSupervisor.pendingApprovalCount(side.sessionId)) {
          return '请先处理旁路问答中的待授权事项'
        }
      }
      return workers.archiveBlocker(id)
    },
    onSessionArchived: (archived) => onArchivedCleanup(archived),
    types: builtInSessionTypes,
    storage,
    eventBus,
    ptyRuntime
  })
  let sweepingDormantGc = false
  let evolution: ReturnType<typeof createEvolutionService> | undefined
  const botSync = createBotInstructionSyncController({
    enabled: () => botEnabled(),
    eventBus,
    sessionService
  })
  let resolveInheritedTaskId = (_session: {
    readonly sessionId: string
    readonly createdBySessionId?: string | null
  }): string | undefined => undefined
  const agentSupervisor = createAgentSupervisor({
    attachmentDir: storage.attachments.inputDirectory,
    defaults: storage.defaults,
    diagnostics,
    storage,
    eventBus,
    sessionService,
    ptyRuntime,
    agentRegistry,
    processHost,
    harborHome: paths.harborHome,
    harborBinDir: paths.binDir,
    beforeSessionSpawn: botSync.beforeSessionSpawn,
    resolveTaskId: (session) => resolveInheritedTaskId(session),
    hasQueuedWork: (sessionId) => {
      const q = storage.queues.get(sessionId)
      return Boolean(!q.paused && (q.sending || q.items.length > 0))
    }
  })
  sessionService.registerRuntime({
    kind: 'structured',
    hasPending: agentSupervisor.hasPendingCreations,
    refreshIdleTimer:agentSupervisor.refreshIdleTimer,
    isLive: agentSupervisor.hasLiveSession,
    supportsResume: agentSupervisor.supportsResume,
    supportsInterrupt: agentSupervisor.supportsInterrupt,
    supportsConfigure: agentSupervisor.supportsConfigure,
    attachmentCapabilities: (kind) => agentRegistry.getAdapter(kind)?.manifest.attachmentCapabilities,
    hibernate: id => agentSupervisor.hibernate(id),
    stop: id => agentSupervisor.stop(id)
  })
  const replayGaps = new Set<string>()
  // Never wake a second copy if listing or reattaching a running process failed.
  const detached = new Set<string>()
  let hostVerified = true
  if (processHost.isExternal) {
    const listed = await processHost.list()
    hostVerified = listed.ok
    if (listed.ok) {
      let attachedExited = false
      for (const info of listed.value) {
        const existing = sessionService.getSession(info.sessionId)
        if (!existing || existing.management === 'archived') {
          if (info.running) {
            await processHost.kill(info.sessionId).catch(() => {})
          }
          continue
        }
        if (info.kind === 'pty') {
          if (info.running) {
            await ptyRuntime.attachHosted?.(info)
          }
        } else if (info.kind === 'pipe') {
          const codex = info.meta.agentKind === 'codex'
          const { start, end } = codex ? latestTurn(storage, info.sessionId) : { start: undefined, end: undefined }
          if (!info.running && start && end && end.seq > start.seq) continue
          const pendingFinish = start && start.event.type === 'turn.started' &&
            start.event.turnId.split('/').at(-1) === info.meta.turnId && info.meta.custom?.pendingFinish
          if (info.running || pendingFinish || info.tailSeq > (info.meta.ackSeq ?? 0)) {
            const attached = await agentSupervisor.attachHostedSession?.(info)
            if (info.running && !attached?.ok) detached.add(info.sessionId)
            if (attached && !attached.ok && attached.error.details?.evictedThrough !== undefined) {
              replayGaps.add(info.sessionId)
              // Never feed a partial protocol stream into a new Agent session.
              if (info.running) await processHost.kill(info.sessionId)
            }
            if (!info.running) attachedExited = true
          }
        }
      }
      if (attachedExited) {
        await new Promise((r) => setTimeout(r, 25))
      }
    }
  }
  sessionService.markStaleSessionsExited(replayGaps)

  const recoverWorkers = () => workers.recover((d) => {
    const id = d.workerSessionId
    if (agentSupervisor.hasLiveSession(id) || ptyRuntime.listSessionIds().includes(id)) {
      return 'live'
    }
    if (!hostVerified || detached.has(id)) {
      return 'unknown'
    }
    return 'stopped'
  })
  const workspaceService = createWorkspaceService({
    diagnostics,
    storage,
    eventBus,
    worktreesRoot: paths.worktreesDir,
    removalsDir: paths.removalsDir,
    async closeSession(id) {
      const stopped = await sessionService.stopSession(id)
      return stopped.ok ? { ok: true, value: undefined } : stopped
    }
  })
  onArchivedCleanup = (archived) => {
    if (archived.launch?.managedWorktree && workspaceService.cleanupManagedWorkerWorktree) {
      void workspaceService
        .cleanupManagedWorkerWorktree(archived.launch.managedWorktree, archived.sessionId)
        .catch(() => {})
    }
  }
  resolveAutomatedParent = (parentId) =>
    sessionService.getSession(parentId)?.launch?.automated === true
  resolveWorkerWaitingApproval = (workerId) =>
    sessionService.getSession(workerId)?.status === 'waiting_approval' ||
    agentSupervisor.pendingApprovalCount(workerId) > 0
  abortTimedOutWorker = (workerId, reason) => {
    const q = storage.queues.get(workerId)
    delete q.insertSeq
    if (q.items.length && !q.paused) {
      q.paused = 'stopped'
      storage.queues.put(workerId, q)
    }
    const msg =
      reason === 'approval_timeout'
        ? 'Approval timed out for automated task'
        : 'Worker timed out without output events'
    if (agentSupervisor.abortExecution) {
      void agentSupervisor
        .abortExecution(workerId, { outcome: 'failed', reason: msg, forceKill: true })
        .catch(() => {})
    } else {
      void agentSupervisor.stop(workerId).catch(() => {})
    }
    if (ptyRuntime.listSessionIds().includes(workerId)) {
      void ptyRuntime.kill(workerId).catch(() => {})
    }
  }
  const bootId = randomUUID()
  const startedAtMs = Date.now()

  let metadata: DaemonPidMetadata = {
    pid: process.pid,
    bootId,
    protocolVersion: PROTOCOL_VERSION,
    socketPath: paths.socketPath,
    wsUrl: '',
    startedAtMs
  }

  let wsServer: WsTransportServer | null = null
  let unixServer: UnixTransportServer | null = null
  let shutdownPromise: Promise<void> | null = null
  let stopHostOnShutdown = false

  const publishHubChanged = () => {
    eventBus.publish({ kind: 'hub', payload: { type: 'hub.changed' } })
  }
  let auditDegradedNotified = false
  const securityAudit = createSecurityAuditLogger({
    logsDir: paths.logsDir,
    onWarning(message) {
      process.stderr.write(`${sanitizeLogLine(message)}\n`)
      if (!auditDegradedNotified) {
        auditDegradedNotified = true
        publishHubChanged()
        eventBus.publish({ kind: 'node', payload: { type: 'node.changed' } })
      }
    }
  })
  let taskPluginAvailable = () => false
  const slots = createPluginSlots(paths.dbPath, {
    storage,
    eventBus,
    sessionService,
    botsRootDir: paths.botsDir,
    pending: new Map(),
    isTaskPluginEnabled: () => taskPluginAvailable()
  })
  const { bots: botService } = slots
  resolveInheritedTaskId = ({ sessionId, createdBySessionId }) => {
    if (!taskPluginAvailable()) return undefined
    const localNid = slots.tasks.getNodeId()
    const all = slots.tasks.list()
    const worker = createdBySessionId && !sessionService.getSession(sessionId)?.botId
    const dispatch = worker ? workers.open(sessionId) : undefined
    const sid = dispatch?.parentSessionId ?? (worker ? createdBySessionId : sessionId)
    if (!sid) return undefined
    const current = all.find(t => {
      if (dispatch?.taskId ? t.id !== dispatch.taskId : t.inlineParent) return false
      const owner = effectiveTaskOwner(all, t)
      return owner === sid || owner === hostKey(localNid, sid)
    })
    if (current) return current.id
    return undefined
  }
  workers.onChange(id => {
    const session = sessionService.getSession(id)
    if (session) eventBus.publish({ kind: 'session', payload: { type: 'session.updated', session } })
  })
  botSync.attachBotService(botService)
  function readSessionPreview(sessionId: string): string | undefined {
    if (resourceHost(sessionId)) return undefined
    const page = storage.readAgentHistory(sessionId, { limit: 64, maxBytes: 32 * 1024 })
    if (!page.events.length) return undefined
    const turnTexts = new Map<string, string[]>()
    const turnOrder: string[] = []
    let latestError: string | undefined
    for (const env of page.events) {
      const ev = env.event
      if (ev.type === 'message.delta' && ev.role === 'assistant' && ev.delta) {
        if (!turnTexts.has(ev.turnId)) {
          turnTexts.set(ev.turnId, [])
          turnOrder.push(ev.turnId)
        }
        turnTexts.get(ev.turnId)!.push(ev.delta)
      } else if (ev.type === 'turn.finished' && ev.errorMessage) {
        latestError = ev.errorMessage
      }
    }
    for (let i = turnOrder.length - 1; i >= 0; i--) {
      const joined = (turnTexts.get(turnOrder[i]!) ?? []).join('').replace(/\s+/g, ' ').trim()
      if (joined) return joined.length > 140 ? joined.slice(0, 139) + '…' : joined
    }
    if (latestError) {
      const clean = latestError.replace(/\s+/g, ' ').trim()
      return clean.length > 140 ? clean.slice(0, 139) + '…' : clean
    }
    return undefined
  }

  // Scheduling and dispatch must agree about ownership and reachability.
  const taskPeerChecks = {
    isLedgerPeer: (hostId: string) => nodes.isLedgerPeer(hostId),
    isPeerOnline: (hostId: string) => {
      const peer = nodes.nodeStatus()?.peers.find(p => p.nodeId === hostId)
      return Boolean(peer && !peer.paused && peer.online && peer.workbench)
    }
  }
  const control = createBusinessControl(paths.configDir, enabled => createBusinessPlugins({
    openTasks: () => slots.tasks, workers, eventBus, recoverWorkers,
    taskLauncher: {
      maxRunning: 4,
      localNodeId: () => nodes.nodeId(),
      ...taskPeerChecks,
      peerName: (hostId) => {
        const peer = nodes.nodeStatus()?.peers.find((p) => p.nodeId === hostId)
        return peer?.alias || peer?.name || hostId.slice(0, 8)
      },
      hasBot: botId => Boolean(botService.get(botId)),
      isSessionRunning: sessionId => {
        if (resourceHost(sessionId)) return false
        const s = sessionService.getSession(sessionId)
        if (!s || s.management === 'archived') return false
        if (agentSupervisor.pendingApprovalCount(sessionId) > 0) return false
        return s.status === 'running'
      },
      stoppedByUser: (id, seq) => storage.queues.get(id).stopSeq === seq,
      async stopRemote(hostId, sessionId) {
        const reply = await delegatePeer(hostId, {
          action: 'stop', sessionId, origin: { botId: 'harbor-task', sessionId }
        })
        if (reply.sessionId !== sessionId || reply.status !== 'interrupted') throw Error('远端停止待确认')
      },
      async stopExecution(sessionId) {
        const session = sessionService.getSession(sessionId)
        if (!session?.botId) throw Error('未找到执行会话')
        if (!['running', 'waiting_input', 'waiting_approval'].includes(session.status)) return
        const result = await agentSupervisor.abortExecution?.(sessionId, {
          outcome: 'interrupted', reason: 'Task paused or cancelled'
        })
        if (!result?.ok) throw Error('停止执行待确认')
      },
      isSessionIdleAfterTurn: sessionId => {
        if (resourceHost(sessionId)) return false
        const s = sessionService.getSession(sessionId)
        if (!s || s.management === 'archived') return false
        if (s.status !== 'idle') return false
        if (agentSupervisor.pendingApprovalCount(sessionId) > 0) return false
        const finished = latestTurn(storage, sessionId).end?.event
        return finished?.type === 'turn.finished' && finished.outcome === 'completed'
      },
      hibernateSession: sessionId => {
        if (resourceHost(sessionId)) return
        return sessionService.hibernateSession(sessionId).then(() => undefined, () => undefined)
      },
      readSessionPreview,
      async cleanupSession(sessionId) {
        await sessionService.archiveSession(sessionId).catch(() => {})
        sessionService.deleteSession(sessionId, true)
      },
      async startConversation(botId, title, prompt, options) {
        const created = await botService.createSession(
          botId,
          title,
          options
            ? {
                ...(options.safetyMode ? { safetyMode: options.safetyMode } : {}),
                ...(options.nativeLaunchMode ? { nativeLaunchMode: options.nativeLaunchMode } : {}),
                ...(options.automated ? { automated: true } : {})
              }
            : undefined
        )
        if (!created.ok) throw Error(created.error.message)
        const { sessionId } = created.value
        return {
          sessionId,
          kickoff: () => agentSupervisor.sendTurn(sessionId, prompt)
        }
      },
      async probeRemoteConversation(hostId, botId, reservedSessionId) {
        const result = await nodes.callPeer(hostId, {
          op: 'delegate', action: 'status', sessionId: reservedSessionId, botId, afterSeq: 0,
          origin: { botId: 'harbor-task', sessionId: reservedSessionId }
        }) as NodeDelegateResult
        if (result.sessionState === 'missing' || (!result.sessionState && result.status === 'failed')) return null
        return remoteTaskLaunch(result, reservedSessionId, botId)
      },
      async startRemoteConversation(hostId, botId, reservedSessionId, title, prompt, options) {
        const current = nodes.nodeStatus()
        const peer = current?.peers.find((p) => p.nodeId === hostId)
        if (!current?.enabled || !peer || !peer.online || peer.paused || !peer.workbench) return null
        const res = (await nodes.callPeer(hostId, {
          op: 'delegate',
          action: 'start',
          reservedSessionId,
          botId,
          title,
          prompt,
          ...(options?.automated ? { automated: true } : {}),
          origin: {
            hostId: current.nodeId,
            ...(current.name?.trim() ? { hostName: truncateUtf16Safe(current.name.trim(), 160) } : {}),
            botId: 'harbor-task',
            botName: 'Tasks',
            sessionId: reservedSessionId
          }
        })) as NodeDelegateResult
        return { ...remoteTaskLaunch(res, reservedSessionId, botId), hostName: peer.alias || peer.name || hostId.slice(0, 8) }
      }
    },
    hasLiveExecution: () => botSync.busy() || sweepingDormantGc || !!evolution?.busy?.() || sessionService.listSessions().some(s =>
      (s.botId || s.createdByBotId) && s.management !== 'archived' &&
      (s.status === 'running' || s.status === 'waiting_input' || s.status === 'waiting_approval' ||
       !!agentSupervisor.pendingApprovalCount(s.sessionId))),
    queue: {
      path: paths.dbPath, storage,
      session: id => sessionService.getSession(id),
      paused: parent => {
        const q = storage.queues.get(parent)
        return Boolean(q.paused || q.sending || q.items.length > 0 || agentSupervisor.pendingApprovalCount(parent))
      },
      send: (id, text, options) => agentSupervisor.sendTurn(id, text, options)
    }
  }, enabled), id => {
    if (id === 'task') {
      resetTaskSync()
      nodes.refreshTaskPermissions()
      if (available('task')) {
        configureTasks()
        scheduleTaskSync()
      }
    } else {
      botGeneration++
      evolution?.dispose()
      evolution = available('bot') ? createBotEvolution() : undefined
      if (available('bot')) void botSync.syncAllExistingBots()
    }
    eventBus.publish({ kind: 'settings', payload: { type: 'settings.changed' } })
    eventBus.publish({ kind: 'node', payload: { type: 'node.changed', topic: 'catalog' } })
    notifyNodes()
  })
  const business = control.runtime
  const { notifications, tick, available, admit } = business
  botEnabled = () => available('bot')
  taskPluginAvailable = () => available('task')
  await botSync.syncAllExistingBots()
  const { scheduleTaskSync, resetTaskSync } = createTaskSync(available, () => nodes, () => slots.tasks, tick)


  const browserAttachmentUploads = new Map<string, Map<string, AttachmentUploadState>>()
  let browserBridge: RemoteBrowserDispatcherBridge | undefined
  const authz = createDefaultAuthzPort()
  const deviceRegistry = createDeviceRegistry(
    join(paths.dataDir, 'devices.db'),
    publishHubChanged,
    (deviceId) => {
      nodes.disconnectDevice(deviceId)
    }
  )

  const nodes = createNodes({
    dataDir: paths.dataDir,
    loopbackOnly: !!options.nodeLoopbackOnly,
    lanLoopbackOnly: !!options.lanLoopbackOnly,
    frontendDistDir: options.frontendDistDir,
    pairWebBaseUrl: options.pairWebBaseUrl,
    lanTlsCertPath: options.lanTlsCertPath,
    lanTlsKeyPath: options.lanTlsKeyPath,
    devices: deviceRegistry,
    authz,
    securityAudit,
    getBrowserBridge: () => browserBridge,
    onHubChanged: publishHubChanged,
    execute: nodeResources({
      admit,
      available,
      defaults: storage.defaults,
      getTasks: () => slots.tasks,
      onTaskClockDrift: (peerId, driftMs) => nodes.setClockDrift(peerId, driftMs),
      onTaskSynced: (fromPeerId) => {
        tick()
        nodes.publish('tasks')
        for (const p of nodes.ledgerPeers()) {
          if (p.nodeId !== fromPeerId) scheduleTaskSync(p.nodeId)
        }
      },
      workspaceService,
      botService,
      sessionService,
      agentSupervisor,
      workers
    }),
    changed: (host, topic) => {
      const nid = nodes.nodeId()
      if (nid && available('task')) slots.tasks.setNodeId(nid)
      eventBus.publish({ kind: 'node', payload: { type: 'node.changed', host, topic } })
      if (!topic || topic === 'tasks') scheduleTaskSync(host)
      clearUncertainBackoff(host)
      void reconcileRemoteDispatches()
      if (!topic || topic === 'catalog') void refreshRecoveredRemoteDispatches(host)
    },
    openWorkbench: (nodeId, send, initialAuthz) =>
      openNodeWorkbench(
        dispatcher.handler,
        nodeId,
        send,
        storage.attachments,
        {
          authz,
          trusted: initialAuthz?.trusted,
          syncTasks: initialAuthz?.syncTasks
        }
      ),
    taskSyncMode: () => !available('task') ? 'disabled' : slots.tasks.syncTrustedByDefault ? 'trusted' : 'confirm',
    getLocalTaskCount: () => (available('task') ? slots.tasks.list().length : 0)
  })
  function configureTasks() {
    if (available('task') && nodes.nodeId()) slots.tasks.setNodeId(nodes.nodeId())
    slots.tasks.setPeerChecks(taskPeerChecks)
  }
  if (available('task')) configureTasks()
  let reconcilingRemote = false
  const uncertainBackoff = createUncertainBackoff()
  function clearUncertainBackoff(hostId?: string) {
    uncertainBackoff.clear(hostId)
  }
  async function refreshRecoveredRemoteDispatches(targetHost?: string) {
    if (!available('bot')) return
    const generation = botGeneration
    const candidates = workers
      .remoteByParent()
      .filter(
        (d) =>
          d.finishedAtMs !== null &&
          d.status === 'failed' &&
          (!targetHost || resourceHost(d.workerSessionId) === targetHost)
      )
    if (!candidates.length) return
    const currentNodes = nodes.nodeStatus()
    if (!currentNodes?.enabled) return
    for (const d of candidates) {
      const hostId = resourceHost(d.workerSessionId)
      if (!hostId) continue
      const peer = currentNodes.peers.find((p) => p.nodeId === hostId)
      if (!peer || !peer.online || peer.paused || !peer.workbench) continue
      const afterSeq = d.endSeq ?? d.startSeq ?? d.beforeSeq
      try {
        const res = (await nodes.callPeer(hostId, {
          op: 'delegate',
          action: 'status',
          sessionId: onHostId(hostId, d.workerSessionId),
          afterSeq
        })) as NodeDelegateResult
        if (generation !== botGeneration || !available('bot')) return
        if (res.status === 'waiting_approval' || res.status === 'waiting_input') {
          workers.noteRemoteRecovery(d.workerSessionId, d.dispatchId, res.status)
        } else if (res.status === 'completed' && typeof res.endSeq === 'number' && res.endSeq > afterSeq) {
          workers.noteRemoteRecovery(d.workerSessionId, d.dispatchId, 'completed')
        } else if (res.status === 'failed') {
          workers.noteRemoteRecovery(d.workerSessionId, d.dispatchId, null)
        }
      } catch {
        if (generation !== botGeneration || !available('bot')) return
        // Ignore transient peer status failures during background recovery refresh.
      }
    }
  }
  async function reconcileRemoteDispatches(targetDispatchId?: string, force = false) {
    if (!available('bot')) return
    const generation = botGeneration
    if (reconcilingRemote && !targetDispatchId) return
    const openDispatches = targetDispatchId
      ? [workers.get(targetDispatchId)].filter((d): d is NonNullable<typeof d> => Boolean(d && !d.finishedAtMs && resourceHost(d.workerSessionId)))
      : workers.openRemote()
    if (!openDispatches.length) {
      if (!targetDispatchId) uncertainBackoff.clear()
      return
    }
    if (!targetDispatchId) reconcilingRemote = true
    try {
      const nowMs = Date.now()
      if (!targetDispatchId) {
        uncertainBackoff.prune(new Set(openDispatches.map((d) => d.dispatchId)))
      }
      const currentNodes = nodes.nodeStatus()
      for (const snapshot of openDispatches) {
        // A previous network await may have finished this dispatch or recorded a stop.
        const d = workers.get(snapshot.dispatchId)
        if (!d || d.finishedAtMs !== null) continue
        // A pending start is still creating the reserved session. Recovery marks interrupted starts uncertain.
        if (d.status === 'pending') continue
        if (!targetDispatchId && !force && d.previousDispatchId && d.status === 'uncertain') {
          if (uncertainBackoff.shouldSkip(d.dispatchId, nowMs)) continue
        }
        const hostId = resourceHost(d.workerSessionId)
        if (!hostId) continue
        const peer = currentNodes?.peers.find((p) => p.nodeId === hostId)
        if (!currentNodes?.enabled || !peer || !peer.online || peer.paused || !peer.workbench) {
          if (d.status !== 'uncertain' || d.errorMessage !== '远端离线待核实') {
            workers.syncRemote(d.dispatchId, {
              status: 'uncertain',
              errorMessage: '远端离线待核实'
            })
          }
          continue
        }
        try {
          const remoteSessionId = onHostId(hostId, d.workerSessionId)
          if (workers.pendingStop(d)) {
            const reply = await delegatePeer(hostId, {
              action: 'stop', sessionId: remoteSessionId,
              origin: { botId: d.botId, sessionId: d.parentSessionId }
            })
            if (generation !== botGeneration || !available('bot')) return
            if (reply.sessionId === remoteSessionId && reply.status === 'interrupted') {
              workers.syncRemote(d.dispatchId, { status: 'interrupted' })
            }
            continue
          }
          const res = (await nodes.callPeer(hostId, {
            op: 'delegate',
            action: 'status',
            sessionId: remoteSessionId,
            afterSeq: d.beforeSeq
          })) as NodeDelegateResult
          if (generation !== botGeneration || !available('bot')) return
          // A running session alone cannot confirm a follow-up whose receipt
          // was lost. Keep it reconcilable with exponential backoff until a
          // result, interaction, or manual resolution arrives.
          if (d.previousDispatchId && d.status === 'uncertain' && res.status === 'running') {
            uncertainBackoff.recordRunning(d.dispatchId, hostId)
            continue
          }
          uncertainBackoff.delete(d.dispatchId)
          const resultSummary = res.summary
            ? JSON.stringify({ ...res.summary, sessionId: d.workerSessionId })
            : undefined
          workers.syncRemote(d.dispatchId, {
            status: res.status,
            endSeq: res.endSeq,
            errorMessage: res.errorMessage ?? null,
            resultSummary: resultSummary ?? null
          })
        } catch {
          if (generation !== botGeneration || !available('bot')) return
          if (d.status !== 'uncertain') {
            workers.syncRemote(d.dispatchId, {
              status: 'uncertain',
              errorMessage: '远端离线待核实'
            })
          }
        }
      }
      tick()
    } finally {
      if (!targetDispatchId) reconcilingRemote = false
    }
  }
  async function listPeerBots() {
    const currentNodes = nodes.nodeStatus()
    if (!currentNodes?.enabled) return []
    const peers = currentNodes.peers.filter((p) => !p.paused && p.online && p.workbench)
    const out: {
      hostId: string
      hostName: string
      online: boolean
      bots: readonly { botId: string; name: string }[]
    }[] = []
    for (const peer of peers) {
      try {
        const snap = (await nodes.callPeer(peer.nodeId, { op: 'list' })) as NodeSnapshot
        out.push({
          hostId: peer.nodeId,
          hostName: peer.alias || peer.name || peer.nodeId.slice(0, 12),
          online: true,
          bots: snap.bots
        })
      } catch {
        // Ignore transient peer disconnects during discovery.
      }
    }
    return out
  }
  function resolvePeer(targetHost: string) {
    const currentNodes = nodes.nodeStatus()
    if (!currentNodes?.enabled) throw Error('多端连接未启用，无法发起跨主机 Bot 委派')
    const peer = currentNodes.peers.find(
      (p) =>
        !p.paused &&
        (p.nodeId === targetHost ||
          p.alias === targetHost ||
          p.name === targetHost ||
          p.nodeId.startsWith(targetHost))
    )
    if (!peer) throw Error('未找到目标配对主机: ' + targetHost)
    if (!peer.online) throw Error('目标主机离线: ' + (peer.alias || peer.name || peer.nodeId.slice(0, 12)))
    if (!peer.workbench) throw Error('目标主机未授权工作台协同控制')
    return { currentNodes, peer }
  }
  async function delegatePeer(
    targetHost: string,
    input: Omit<Extract<import('@harbor/contracts').NodeOperation, { op: 'delegate' }>, 'op'>
  ) {
    const { currentNodes, peer } = resolvePeer(targetHost)
    const origin = input.origin
      ? {
          ...input.origin,
          ...(input.origin.botName?.trim()
            ? { botName: truncateUtf16Safe(input.origin.botName.trim(), 160) }
            : {}),
          hostId: currentNodes.nodeId,
          ...(currentNodes.name?.trim()
            ? { hostName: truncateUtf16Safe(currentNodes.name.trim(), 160) }
            : {})
        }
      : undefined
    const res = (await nodes.callPeer(peer.nodeId, {
      op: 'delegate',
      ...input,
      ...(origin ? { origin } : {})
    })) as NodeDelegateResult
    return {
      hostId: peer.nodeId,
      hostName: peer.alias || peer.name,
      ...res
    }
  }
  let update: ReturnType<typeof setTimeout> | undefined
  function notifyNodes() {
    if (update) return
    update = setTimeout(() => {
      update = undefined
      nodes.publish('catalog')
    }, 250)
  }
  function notifyAgentPluginsChanged(affectedKind?: string) {
    for (const existing of sessionService.listSessions()) {
      if (existing.management === 'archived' || existing.agentMode !== 'structured' || !existing.agentKind) {
        continue
      }
      if (affectedKind && existing.agentKind !== affectedKind) {
        continue
      }
      const nextCaps = defaultAttachmentCapabilities(
        existing.agentKind,
        agentRegistry.getAdapter(existing.agentKind)?.manifest.attachmentCapabilities
      )
      sessionService.updateAgentState(existing.sessionId, {
        attachmentCapabilities: nextCaps
      })
    }
    eventBus.publish({ kind: 'settings', payload: { type: 'settings.changed' } })
    eventBus.publish({ kind: 'node', payload: { type: 'node.changed', topic: 'catalog' } })
    notifyNodes()
  }
  function resolveInherentResourceRoots(): string[] {
    return normalizeResourceRoots([
      ...workspaceService.list().filter((w) => w.workspaceId !== '__harbor_bots__').map((w) => w.path),
      ...sharedSessionRoots(sessionService.listSessions()),
      ...(available('bot') ? botService.list().map(b => b.homePath) : []),
      paths.botsDir,
      paths.worktreesDir,
      join(paths.dataDir, 'chat-inputs'),
      join(paths.dataDir, 'chat-attachments'),
      join(paths.dataDir, 'conversation-assets'),
      tmpdir(),
      '/tmp'
    ])
  }
  const resources = createResources({
    dir: join(paths.dataDir, 'conversation-assets'),
    harborHome: paths.harborHome,
    roots: resolveInherentResourceRoots,
    blockedPorts: () => {
      const ports: Array<number | string> = [4310, 4311, ...nodes.listeningPorts()]
      if (wsServer?.port) ports.push(wsServer.port)
      if (process.env.HARBOR_WEB_PORT) ports.push(process.env.HARBOR_WEB_PORT)
      if (process.env.HARBOR_WS_PORT) ports.push(process.env.HARBOR_WS_PORT)
      return ports
    },
    session: id => sessionService.getSession(id),
    history: id => storage.listAgentEvents(id)
  })
  const createBotEvolution = () => process.env.HARBOR_DISABLE_EVOLUTION === '1'
    ? undefined
    : createEvolutionService({
        getBot: (botId) => botService.get(botId),
        listBots: () => botService.list(),
        getBotDefaults: (botId) => {
          const bot = botService.get(botId)
          if (!bot) return {}
          const resolved = resolveDefaults(storage.defaults.list(), {
            botId,
            botAgent: bot.agentKind
          })
          return {
            agentKind: resolved.agent ?? bot.agentKind,
            ...(resolved.model ? { model: resolved.model } : {}),
            ...(resolved.speed ? { speed: resolved.speed } : {}),
            ...(resolved.effort ? { effort: resolved.effort } : {})
          }
        },
        getBotMemory: (botId) => botService.getMemory(botId),
        setBotMemory: (input) => botService.setMemory(input),
        manageBotNote: async (botId, input) => {
          const bot = botService.get(botId)
          if (!bot) throw Error(`Bot not found: ${botId}`)
          const outcome = await manageBotTopicNote(bot.homePath, input)
          if (input.action === 'save') {
            await botService.syncInstructions(botId).catch(() => {})
          }
          return outcome
        },
        getSession: (sessionId) => sessionService.getSession(sessionId),
        listSessionsByBot: (botId) =>
          sessionService
            .listSessions()
            .filter(
              (s) =>
                s.management !== 'archived' &&
                !s.sideOfSessionId &&
                (s.botId === botId || s.createdByBotId === botId)
            ),
        listAgentEvents: (sessionId, afterSeq) => storage.listAgentEvents(sessionId, afterSeq),
        listDispatchesByBot: (botId) => {
          const botSessions = sessionService
            .listSessions()
            .filter((s) => s.botId === botId && !s.sideOfSessionId)
          return botSessions.flatMap((s) => workers.byParent(s.sessionId))
        },
        getDispatch: (dispatchId) => workers.get(dispatchId),
        runReplyOnlyTurn: (req) => runReplyOnlyAdapterTurn(agentRegistry, req)
      })
  if (available('bot')) evolution = createBotEvolution()
  const unsubscribeEvents = eventBus.subscribe(event => {
    if (event.kind === 'agent') {
      resources.observe(event.payload)
      if (
        evolution &&
        available('bot') &&
        event.payload.event.type === 'turn.finished' &&
        !evolution.isInternalSession(event.payload.sessionId)
      ) {
        const latestDispatch = workers.latest(event.payload.sessionId)
        if (
          latestDispatch &&
          (latestDispatch.status === 'completed' || latestDispatch.status === 'failed') &&
          latestDispatch.endSeq === event.payload.seq
        ) {
          evolution.notifyDispatchFinished(latestDispatch)
        } else {
          evolution.notifyBotTurnFinished(event.payload.sessionId, event.payload.seq)
        }
      }
    }
    if (event.kind === 'session' && event.payload.type === 'session.removed') resources.remove(event.payload.sessionId)
    if (!nodes.connected()) return
    if (event.kind === 'settings') nodes.publish('settings')
    if (event.kind === 'bot' || event.kind === 'workspace' || event.kind === 'session' || (event.kind === 'agent' &&
          /^(session\.|turn\.|approval\.|agent\.|config\.)/.test(event.payload.event.type))) notifyNodes()
  })
  let taskVersions = ''
  function cleanupAttachments() {
    try {
      storage.attachments.cleanup()
    } catch (error) {
      console.error('Chat attachment cleanup failed:', sanitizeLogArg(error))
    }
  }
  cleanupAttachments()
  const attachmentTimer = setInterval(cleanupAttachments, 3600000)
  attachmentTimer.unref()
  const dormantArchiveMs =
    options.dormantWorkerArchiveMs ?? DEFAULT_DORMANT_WORKER_ARCHIVE_MS
  async function sweepDormantWorkerArchiveGc() {
    if (sweepingDormantGc || dormantArchiveMs <= 0) return
    sweepingDormantGc = true
    try {
      const now = Date.now()
      for (const s of sessionService.listSessions()) {
        if (
          s.management === 'archived' ||
          s.keepAlive ||
          s.sideOfSessionId ||
          s.botId || !s.createdByBotId
        ) {
          continue
        }
        if (s.status !== 'dormant') continue
        if (now - s.updatedAtMs < dormantArchiveMs) continue
        if (
          agentSupervisor.hasLiveSession(s.sessionId) ||
          agentSupervisor.pendingApprovalCount(s.sessionId) > 0 ||
          workers.open(s.sessionId) ||
          workers.archiveBlocker(s.sessionId)
        ) {
          continue
        }
        const hasHistory =
          Boolean(s.externalSessionId) ||
          Boolean(workers.latest(s.sessionId)?.finishedAtMs) ||
          storage.lastAgentSeq(s.sessionId) > 0
        if (!hasHistory) continue
        await sessionService.archiveSession(s.sessionId).catch(() => {})
      }
    } finally {
      sweepingDormantGc = false
    }
  }
  const taskTimer = setInterval(() => {
    if (available('task')) {
      const versions = slots.tasks.list().map(t => [t.id, t.version, t.stopPending, t.wakeUncertain, t.manualHold].join(':')).join(',')
      if (versions !== taskVersions) {
        taskVersions = versions
        eventBus.publish({ kind: 'node', payload: { type: 'node.changed', topic: 'tasks' } })
        if (nodes.connected()) {
          nodes.publish('tasks')
          scheduleTaskSync()
        }
      }
    }
    if (available('bot')) {
      workers.sweepWatchdog()
      void sweepDormantWorkerArchiveGc()
      void reconcileRemoteDispatches()
    }
    tick()
  }, Math.min(1500, Math.max(50, Math.min(
    options.workerWatchdog?.idleTimeoutMs ?? 1500,
    options.workerWatchdog?.automatedApprovalTimeoutMs ?? 1500,
    options.dormantWorkerArchiveMs ?? 1500,
    1500
  ))))
  taskTimer.unref()
  const dispatcher = createRpcDispatcher({
    authz,
    securityAudit,
    readResource: resources.load,
    async manageMemory(input) {
      const { bot, action, name = 'MEMORY.md' } = input
      const record = botService.get(bot)
      if (!record) throw Error('Bot unavailable')
      const home = record.homePath
      const read = () => manageBotTopicNote(home, { action: 'read', name })
      const projects = () => workspaceService.list().filter(w => w.workspaceId !== '__harbor_bots__')
      if (action === 'review') {
        const note = await read()
        if (input.version !== note.version) throw Error('Memory changed. Reload before reviewing.')
        return { ...note, suggestions: await reviewMemory(note.text, projects()), canRestore: await hasRepairBackup(home, note) }
      }
      const repairing = action === 'repair' || action === 'restore'
      const text = repairing ? await prepareRepair(home, await read(), input, projects()) : input.text
      const operation = repairing ? 'save' : action
      if (operation === 'save' && name === 'MEMORY.md') {
        if (!input.version) throw Error('Invalid Bot memory update')
        const result = await botService.setMemory({
          botId: bot, memoryMarkdown: text, expectedMemoryHash: input.version
        })
        if (!result.ok) throw Error(result.error.message)
      } else {
        const outcome = await manageBotTopicNote(home, { name, action: operation, text, version: input.version })
        if (operation === 'save' || operation === 'delete') await botService.getMemory(bot)
        if (operation !== 'save') return { ...outcome, canRestore: await hasRepairBackup(home, outcome) }
      }
      const updated = await read()
      return { ...updated, canRestore: await hasRepairBackup(home, updated) }
    },
    attachments: storage.attachments,
    plugins: control.request,
    manageAutostart: createAutostartManager({
      harborHome: paths.harborHome,
      entryPath: fileURLToPath(new URL('../../index.js', import.meta.url))
    }).handle,
    admitBusiness: admit,
    queues: storage.queues,
    queueTurn: id => {
      const { start, end, stale } = latestTurn(storage, id)
      return {
        seq: start?.seq ?? 0,
        stale,
        outcome: start && end?.event.type === 'turn.finished' ? end.event.outcome : undefined
      }
    },
    defaults: storage.defaults,
    readUsage: storage.readUsage,
    modelOptions: kind => readModelOptions(agentRegistry, kind),
    manageAgentPlugins: async (params, canManageLocal) => {
      const action = params.action ?? 'list'
      if (action === 'list') {
        return { ok: true, value: await agentPluginManager.snapshot(canManageLocal, params.progressOnly) }
      }
      if (action === 'reload') {
        if (!canManageLocal) {
          const result = await agentPluginManager.reloadExisting()
          if (result.ok) notifyAgentPluginsChanged()
          return result
        }
        const snap = await agentPluginManager.reloadSnapshot(canManageLocal)
        notifyAgentPluginsChanged()
        return { ok: true, value: snap }
      }
      if (action === 'installLink') {
        const target = params.targetPath ?? params.dir ?? ''
        const res = await agentPluginManager.installLink(target, canManageLocal)
        if (res.ok) notifyAgentPluginsChanged()
        return res
      }
      if (action === 'installPackage') {
        const res = await agentPluginManager.installPackage(params.packageBase64 ?? '', canManageLocal)
        if (res.ok) notifyAgentPluginsChanged()
        return res
      }
      if (action === 'checkUpdates') {
        return agentPluginManager.checkUpdates(canManageLocal, params.registryUrl)
      }
      if (action === 'installCli') {
        const result = await installAgentCli(params, canManageLocal, () => agentPluginManager.reloadSnapshot(canManageLocal))
        if (result.ok) notifyAgentPluginsChanged()
        return result
      }
      if (action === 'installOnline') {
        const targetId = params.pluginId ?? params.id ?? ''
        const res = await agentPluginManager.installOnline(targetId, canManageLocal, params.registryUrl, params.expectedPackage)
        if (res.ok) notifyAgentPluginsChanged(targetId || undefined)
        return res
      }
      const targetId = params.pluginId ?? params.id ?? params.targetPath ?? params.dir ?? ''
      const res = await agentPluginManager.uninstall(targetId, canManageLocal, {
        purgeData: params.purgeData
      })
      if (res.ok) notifyAgentPluginsChanged()
      return res
    },
    get tasks() { return available('task') ? slots.tasks : undefined },
    onTasksChanged: () => {
      tick()
      eventBus.publish({ kind: 'node', payload: { type: 'node.changed', topic: 'tasks' } })
      nodes.publish('tasks')
      scheduleTaskSync()
    },
    getTaskSyncMeta: () => ({
      nodeId: nodes.nodeId() || slots.tasks.getNodeId(),
      localName: nodes.nodeStatus()?.name,
      clockDrifts: nodes.clockDrifts()
    }),
    disableTaskSyncPeer: (peerId) => {
      nodes.disableTaskSyncPeer(peerId)
    },
    resolveTaskPeerName: (hostId) => {
      const status = nodes.nodeStatus()
      if (!status) return undefined
      if (hostId === status.nodeId) return { name: status.name || '本机', online: true }
      const peer = status.peers.find((p) => p.nodeId === hostId)
      if (!peer) return { name: hostId.slice(0, 8), online: false }
      return {
        name: peer.alias || peer.name || hostId.slice(0, 8),
        online: !peer.paused && peer.online && peer.workbench === true
      }
    },
    stopLocalTaskSessions: async (sessionIds) => {
      const stopped: string[] = []
      for (const sid of sessionIds) {
        const s = sessionService.getSession(sid)
        if (!s || s.management === 'archived') continue
        await sessionService.stopSession(sid).catch(() => {})
        await sessionService.archiveSession(sid).catch(() => {})
        stopped.push(sid)
      }
      return stopped
    },
    readSessionPreview,
    workers, notifications,
    diagnostics,
    onNodeRequest: nodes.request,
    onNodeDisconnect: nodes.disconnect,
    listPeerBots,
    resolvePeerHost: host => resolvePeer(host).peer.nodeId,
    delegatePeer,
    reconcileRemote: (targetDispatchId?: string) => reconcileRemoteDispatches(targetDispatchId, true),
    onHubRequest: async (method, params, stillAuthorized) => {
      if (method === 'hub.status') {
        return { ok: true, value: nodes.hubStatus() }
      }
      if (method === 'hub.manage') {
        return nodes.manageHub(params, stillAuthorized)
      }
      return { ok: false, error: { code: 'NOT_FOUND', message: `Unknown hub method: ${method}` } }
    },
    ptyRuntime,
    workspaceService,
    sessionService,
    agentSupervisor,
    botService,
    get evolution() { return evolution },
    eventBus,
    getMetadata: () => metadata,
    getProcessHostStatus: async () => {
      const phPaths = resolveProcessHostPaths(paths.runDir)
      const listRes = await processHost.list()
      const hostedCount = listRes.ok ? listRes.value.filter((p) => p.running).length : 0
      if (!processHost.isExternal) {
        return { mode: 'inline', alive: true, pid: process.pid, hostedCount }
      }
      const pidMeta = await readProcessHostPid(phPaths.pidPath)
      return {
        mode: 'external',
        alive: listRes.ok,
        pid: pidMeta?.pid ?? null,
        socketPath: phPaths.socketPath,
        hostedCount
      }
    },
    onShutdown: (shutdownOpts) => shutdown(shutdownOpts)
  })

  browserBridge = {
    bootId,
    onConnect: (conn) => dispatcher.handler.onConnect(conn),
    onDisconnect: (conn) => {
      browserAttachmentUploads.delete(conn.id)
      dispatcher.handler.onDisconnect(conn)
    },
    onPermissionsChanged: (conn) => dispatcher.handler.onPermissionsChanged?.(conn),
    onRpcRequest: (conn, req) => dispatcher.handler.onRpcRequest(conn, req),
    onPtyWrite: (conn, sid, data) => dispatcher.handler.onPtyWrite(conn, sid, data),
    onPtyFencedWrite: (conn, sid, pgid, data) => dispatcher.handler.onPtyFencedWrite(conn, sid, pgid, data),
    onPtyFlow: (conn, sid, action) => dispatcher.handler.onPtyFlow(conn, sid, action),
    transferAttachment(connId, method, params, native) {
      let map = browserAttachmentUploads.get(connId)
      if (!map) {
        map = new Map()
        browserAttachmentUploads.set(connId, map)
      }
      return transferAttachmentChunk(storage.attachments, map, method, params, native)
    }
  }

  const shutdown = (shutdownOpts?: { readonly stopProcessHost?: boolean }): Promise<void> => {
    if (shutdownOpts?.stopProcessHost) {
      stopHostOnShutdown = true
    }
    if (shutdownPromise) {
      return shutdownPromise
    }

    shutdownPromise = (async () => {
      const preserveHosted = processHostMode === 'external' && !stopHostOnShutdown
      unsubscribeEvents()
      clearTimeout(update)
      business?.close()
      const activeWs = wsServer
      const activeUnix = unixServer
      wsServer = null
      unixServer = null

      await Promise.allSettled([
        nodes.close(),
        activeWs ? activeWs.close() : Promise.resolve(),
        activeUnix ? activeUnix.close() : Promise.resolve()
      ])
      browserAttachmentUploads.clear()
      deviceRegistry.close()

      resetTaskSync()
      clearInterval(taskTimer)
      clearInterval(attachmentTimer)
      evolution?.dispose()
      slots.close()
      dispatcher.dispose()
      workers.close()
      await botSync.dispose()
      await agentSupervisor.dispose(preserveHosted ? { preserveHosted: true } : undefined).catch(() => {})
      sessionService.dispose()
      await ptyRuntime.dispose(preserveHosted ? { preserveHosted: true } : undefined).catch(() => {})
      if (preserveHosted) {
        await processHost.prepareHandover().catch(() => {})
        await processHost.dispose().catch(() => {})
      } else {
        await processHost.shutdown().catch(() => {})
      }
      await resources.close()
      diagnostics.dispose()
      storage.close()
      await securityAudit.close()
      await removeOwnPidFile(paths.pidPath, bootId)
    })()

    return shutdownPromise
  }

  const getServerInfo = (): Readonly<Record<string, unknown>> => ({
    chatAttachments: true,
    pid: metadata.pid,
    bootId: metadata.bootId,
    wsUrl: metadata.wsUrl,
    socketPath: metadata.socketPath,
    startedAtMs: metadata.startedAtMs
  })

  try {
    const wsHost = options.wsHost?.trim() || process.env.HARBOR_WS_HOST?.trim() || '127.0.0.1'
    const wsPort = resolveWsPort(options.wsPort)
    const allowedOrigins = resolveAllowedOrigins(options.wsAllowedOrigins)

    const wsRes = await startWsTransport({
      attachments: storage.attachments,
      localResourceAction: async (query, action) => {
        if (process.platform !== 'darwin') {
          throw Object.assign(Error('当前平台暂不支持此本机文件操作'), { name: 'ResourceError', resourceCode: 'UNSUPPORTED_TYPE' })
        }
        const file = await resources.localFile({ ...query, offset: 0 }, action)
        await promisify(execFile)('/usr/bin/open', action === 'reveal' ? ['-R', file] : [file], { timeout: 10000 })
      },
      getLocalImageRoots: resolveInherentResourceRoots,
      harborHome: paths.harborHome,
      host: wsHost,
      port: wsPort,
      allowedOrigins,
      token,
      handler: dispatcher.handler,
      getServerInfo,
      securityAudit
    })
    if (!wsRes.ok) {
      throw new Error(`Failed to start WebSocket transport: ${wsRes.error.message}`)
    }
    wsServer = wsRes.value

    metadata = {
      pid: process.pid,
      bootId,
      protocolVersion: PROTOCOL_VERSION,
      socketPath: paths.socketPath,
      wsUrl: wsServer.wsUrl,
      startedAtMs
    }

    const unixRes = await startUnixTransport({
      socketPath: paths.socketPath,
      handler: dispatcher.handler,
      getServerInfo,
      securityAudit
    })
    if (!unixRes.ok) {
      throw new Error(`Failed to start Unix transport: ${unixRes.error.message}`)
    }
    unixServer = unixRes.value
    // Only the successful publisher can claim the previous owner's outbox.
    control.verifySelection()
    business.claim()

    metadata = {
      ...metadata,
      socketPath: unixServer.socketPath
    }

    await nodes.restore().catch((error) =>
      console.error('Node listener unavailable:', sanitizeLogArg(error))
    )
    if (available('task') && nodes.nodeId()) slots.tasks.setNodeId(nodes.nodeId())
    scheduleTaskSync()
    await writePidMetadataAtomic(paths.runDir, paths.pidPath, metadata)
  } catch (cause) {
    await shutdown().catch(() => {})
    throw cause
  }

  return {
    metadata,
    token,
    paths,
    shutdown
  }
}
