import { createExecutionPort } from './execution-port.js'
import { createResources } from './resources.js'
import { openNodeWorkbench } from './node-workbench.js'
import { nodeResources } from './node-resources.js'
import { createNodes } from '../../nodes/index.js'
import { createPluginSlots } from './plugin-slots.js'
import { material, historicalDelivery, mergeChange, reviewChange, reportPreview } from './task-git.js'
import { createBotInstructionSyncController } from './bot-sync.js'
import { createBusinessControl, validateBusinessSelection } from './business-control.js'
import { createBusinessPlugins } from './business-plugins.js'
import { createLanService } from './lan.js'
import { createProjectMemory } from './project-memory.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  guardedCommand,
  readModelOptions,
  createAgentRegistry,
  loadAgentPluginsIntoRegistry
} from '@harbor/agent-adapters'
import { createHarborError, err, PROTOCOL_VERSION, type DaemonPidMetadata } from '@harbor/contracts'
import {
  projectMemory as notes,
  createInteractions,
  createWorkerService,
  executionEvidence,
  builtInSessionTypes,
  createAgentSupervisor,
  type TaskExecutor,
  createEventBus,
  createSessionService,
  createSqliteStorage,
  createWorkspaceService,
  RuntimeDiagnostics,
  recoverWorkspaceRemovals
} from '@harbor/core'
import { createPtyRuntime } from '@harbor/pty'
import { ensurePrivateDir, loadOrCreateToken } from '../../auth/index.js'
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
  readonly processHost?: 'external' | 'inline'
}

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
  const pluginLoadResult = await loadAgentPluginsIntoRegistry(
    agentRegistry,
    paths.agentsConfigDir
  )
  for (const pluginErr of pluginLoadResult.errors) {
    process.stderr.write(`Harbor agent plugin warning (${pluginErr.file}): ${pluginErr.message}\n`)
  }
  const workers = createWorkerService(paths.dbPath, eventBus, true, id => {
    const start = storage.latestAgentEvent(id, 'turn.started')
    if (start?.event.type === 'turn.started') return { seq: start.seq, id: start.event.turnId }
  })
  const sessionService = createSessionService({
    archiveBlocker(id) {
      if (agentSupervisor.pendingApprovalCount(id) || interactions.pending(id) ||
          (business?.available('task') && (tasks.readOnly(id) || tasks.reviewing(id)))) {
        return '请先处理会话中的待确认、待授权或待验收事项'
      }
      return workers.archiveBlocker(id)
    },
    types: builtInSessionTypes,
    storage,
    eventBus,
    ptyRuntime
  })
  const interactions = createInteractions(paths.dbPath)
  const botSync = createBotInstructionSyncController({
    eventBus,
    sessionService
  })
  function memoryScope(id: string, initialWorkspace?: string) {
    const session = sessionService.getSession(id)
    const task = business?.available('task') ? tasks.context({ session: id, action: 'read' }).task : undefined
    const workspace = initialWorkspace ?? session?.workspaceId
    const path = workspace && workspace !== '__harbor_bots__' ? workspaceService.get(workspace)?.path : undefined
    return { path, task }
  }
  const memory = createProjectMemory(paths.harborHome, memoryScope)
  let business: ReturnType<typeof createBusinessPlugins> | undefined
  const agentSupervisor = createAgentSupervisor({
    prepareMemory: memory.prepare,
    turnContext: id => {
      const pending = interactions.pending(id)
      const guidance = pending && !pending.busy
        ? 'Pending request ' + pending.id + '. Discussion only. To revise a question use harbor session request --replace ' + pending.id + ' --question "...".'
        : 'When human input is necessary, use harbor session request --question "..." [--choices JSON] (array of {question,options,reason?}) then stop. For final review use harbor session request --review "summary and verification" then stop. Never self-approve. Use the linked delivery command for rich artifacts.'
      const experience = memoryScope(id).path
        ? '\n[Harbors] Use relevant project experience without redundant queries. After verified work, maintain reusable project facts, never credentials, permissions or transcripts. Use harbor memory search "keywords" --json when needed. Use harbor memory save <topic> --text "lesson" for new facts. For existing topics use update --text "corrected lesson", feedback --text success|failure or forget, each with <topic> --revision <version from search>. Respect locked notes. Do not change memory during read-only work.'
        : ''
      return (business?.context(id) ?? '') + '\n[Harbors] ' + guidance + experience
    },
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
    protectedRoots: (): string[] => workspaceService.list().map(w => w.path),
    beforeSessionSpawn: botSync.beforeSessionSpawn
  })
  let previewActive = (_id:string) => false
  sessionService.registerRuntime({
    kind: 'structured',
    hasPending: agentSupervisor.hasPendingCreations,
    refreshIdleTimer:agentSupervisor.refreshIdleTimer,
    isLive: agentSupervisor.hasLiveSession,
    supportsResume: agentSupervisor.supportsResume,
    supportsInterrupt: agentSupervisor.supportsInterrupt,
    supportsConfigure: agentSupervisor.supportsConfigure,
    hibernate: async id => previewActive(id)
      ? err(createHarborError('CONFLICT', '待验收的预览仍在使用此会话'))
      : agentSupervisor.hibernate(id),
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
          const start = codex && storage.latestAgentEvent(info.sessionId, 'turn.started')
          const end = codex && storage.latestAgentEvent(info.sessionId, 'turn.finished')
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

  function interruptedByRestart(id: string, seq: number) {
    const session = sessionService.getSession(id)
    if (!hostVerified || detached.has(id) || replayGaps.has(id) || !session?.resumable ||
        session.status !== 'dormant' || session.management === 'archived' ||
        session.pendingApprovalCount || agentSupervisor.hasLiveSession(id)) return false
    const tail = storage.latestAgentEvent(id)
    if (tail?.event.type !== 'session.status' || tail.event.reason !== 'Daemon restarted; session hibernated') return false
    const start = storage.latestAgentEvent(id, 'turn.started')
    if (start?.seq !== seq || start.event.type !== 'turn.started') return false
    const tools = new Set<string>()
    const approvals = new Set<string>()
    let cursor = seq
    for (const {event,seq: next} of storage.listAgentEvents(id, seq)) {
      if (next !== ++cursor || event.type === 'turn.finished' || event.type === 'agent.exited') return false
      if (event.type === 'session.status' && ['waiting_input', 'waiting_approval'].includes(event.status)) return false
      if (event.type === 'tool.started') tools.add(event.toolCallId)
      if (event.type === 'tool.finished') tools.delete(event.toolCallId)
      if (event.type === 'approval.requested') approvals.add(event.requestId)
      if (event.type === 'approval.resolved') approvals.delete(event.requestId)
    }
    return cursor === tail.seq && !tools.size && !approvals.size
  }
  const recoverWorkers = () => workers.recover(d => {
    const id = d.workerSessionId
    const start = storage.latestAgentEvent(id, 'turn.started')
    if (start?.event.type !== 'turn.started' || start.seq !== d.startSeq || start.event.turnId !== d.turnId) return
    if (agentSupervisor.hasLiveSession(id)) return 'live'
    if (interruptedByRestart(id, start.seq)) return 'stopped'
  })
  const workspaceService = createWorkspaceService({
    readDiff: path => slots.readDiff(path),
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

  let lan: ReturnType<typeof createLanService>
  function projectRoot(id: string) {
    const workspace = workspaceService.get(id)
    if (!workspace) throw Error('项目已移除')
    return workspace.path
  }
  function targetBranch(id: string) {
    return storage.defaults.list().find(row => row.scope === 'workspace' && row.id === id)?.values.targetBranch
  }
  const executor: TaskExecutor = {
    interactionChanged(id) {
      const session = sessionService.getSession(id)
      if (session) eventBus.publish({kind:'session', payload:{type:'session.updated',session}})
    },
    ...createExecutionPort({
      stoppedByUser: (id, seq) => storage.queues.get(id).stopSeq === seq,
      storage, supervisor: agentSupervisor, session: id => sessionService.getSession(id),
      acquire() {
        if (!business) throw Error('Orchestration unavailable')
        return business.acquireExecution()
      },
      async start(bot, title) {
        const result = await botService.createSession(bot, title)
        if (!result.ok) throw Error(result.error.message)
        return result.value.sessionId
      },
      async send(session, message, beforeSend) {
        const workerContext = workers.context(session, tasks.notificationState(session).binding)
        const result = await agentSupervisor.sendTurn(session, message, { workerContext, beforeSend })
        if (!result.ok) throw Object.assign(Error(result.error.message), {
          uncertain: ['TIMEOUT', 'OUTCOME_UNKNOWN'].includes(result.error.code)
        })
      }
    }),
    canRecover(id, seq, bot) {
      return sessionService.getSession(id)?.botId === bot && interruptedByRestart(id, seq)
    },
    execution: task => workers.executionForTask(executionEvidence(task), id => sessionService.getSession(id),
      id => agentSupervisor.pendingApprovalCount(id)),
    failedLaunch(task,parent,worker){
      const d=workers.latest(worker)
      return d?.taskId===task && d.parentSessionId===parent && d.status==='failed' && !d.startSeq
    },
    validFailure(task, session, worker, dispatch) {
      const d = workers.get(dispatch)
      return d?.taskId === task.id && d.botId === task.bot && d.workerSessionId === worker &&
        d.status === 'failed' && !!task.linked?.includes(session) && task.linked.includes(d.parentSessionId)
    },
    sessionBusy(id) {
      const s = sessionService.getSession(id)
      return !!s && (['running', 'waiting_input', 'waiting_approval', 'starting'].includes(s.status) || !!s.pendingApprovalCount)
    },
    interrupted(id, after) {
      const end = storage.latestAgentEvent(id, 'turn.finished')
      return !!end && end.seq > after && end.event.type === 'turn.finished' && end.event.outcome === 'interrupted'
    },
    historical(id, session) {
      const summary = agentSupervisor.readLatestSummary(session)
      if (!summary.ok || summary.value.errorMessage || summary.value.historyIncomplete) return
      return historicalDelivery(projectRoot(id), summary.value.assistantReply)
    },
    inspectChange: (id,base,commit,file) => material(projectRoot(id),base,commit,file),
    preview(id, delivery, file) {
      const root = workspaceService.get(id)?.path
      return root ? reportPreview(root, delivery, targetBranch(id), file) : undefined
    },
    review: (id, commit) => reviewChange(projectRoot(id), commit, targetBranch(id)),
    merge(id, commit, base, target = 'main') {
      const branch = targetBranch(id)
      if (branch && branch !== target) throw Error('交付目标已变更，请重新核对')
      mergeChange(projectRoot(id), commit, base, target)
    },
    deliverySource(task, dispatch) {
      const d = workers.get(dispatch)
      if (!d || d.status !== 'completed' || d.taskId !== task.id || d.botId !== task.bot ||
          !task.linked?.includes(d.parentSessionId) ||
          d.taskBinding !== tasks.notificationState(d.parentSessionId).binding) return
      const worker = sessionService.getSession(d.workerSessionId)
      if (!worker || worker.createdByBotId !== task.bot || worker.createdBySessionId !== d.parentSessionId ||
          worker.workspaceId === '__harbor_bots__') return
      const project = workspaceService.get(worker.workspaceId)
      if (project) return { projectId: worker.workspaceId, projectName: project.name, worker: d.workerSessionId }
    }
  }
  const slots = createPluginSlots(paths.configDir, paths.dbPath, executor, {
    storage, eventBus, sessionService, botsRootDir: paths.botsDir, pending: new Map()
  }, agentRegistry)
  const { tasks, bots: botService, releases } = slots
  workers.onChange(id => {
    const session = sessionService.getSession(id)
    if (session) eventBus.publish({ kind: 'session', payload: { type: 'session.updated', session } })
  })
  await releases.restore()
  botSync.attachBotService(botService)
  await botSync.syncAllExistingBots()
  previewActive = id => {
    const parent = sessionService.getSession(id)?.createdBySessionId
    return tasks.hasReviewPreview(id, parent)
  }
  const control = createBusinessControl(paths.configDir, releases.request, enabled => createBusinessPlugins({
    interactions, tasks, workers, eventBus, recoverWorkers,
    hasLiveExecution: () => sessionService.listSessions().some(s =>
      (s.botId || s.createdByBotId) && s.management !== 'archived' &&
      (s.status === 'running' || s.status === 'waiting_input' || s.status === 'waiting_approval' ||
       !!agentSupervisor.pendingApprovalCount(s.sessionId))),
    queue: {
      path: paths.dbPath, storage,
      session: id => sessionService.getSession(id),
      send: (id, text, options) => agentSupervisor.sendTurn(id, text, options)
    }
  }, enabled), notifyNodes)
  business = control.runtime
  const { notifications, tick, available, admit } = business
  const nodes = createNodes(paths.dataDir, !!options.nodeLoopbackOnly,
    nodeResources({admit, available, interactions, tasks, workspaceService, botService, sessionService, agentSupervisor, workers}),
    (host, topic) => eventBus.publish({ kind: 'node', payload: { type: 'node.changed', host, topic } }),
    (nodeId,send,viaPhone) => openNodeWorkbench(dispatcher.handler,nodeId,send,()=>readModelOptions(agentRegistry),storage.attachments,viaPhone))
  let update: ReturnType<typeof setTimeout> | undefined
  function notifyNodes() {
    if (update) return
    update = setTimeout(() => {
      update = undefined
      nodes.publish('catalog')
    }, 250)
  }
  const resources = createResources({
    dir: join(paths.dataDir, 'conversation-assets'),
    roots: () => workspaceService.list().filter(w=>w.workspaceId !== '__harbor_bots__').map(w=>w.path),
    session: id => sessionService.getSession(id),
    history: id => storage.listAgentEvents(id),
    project: id => workspaceService.get(id)?.path,
    task: id => available('task') ? tasks.list().find(t=>t.id === id) : undefined,
    delivery: tasks.saved,
    document: (id,ref,version) => Buffer.from(tasks.asset(id,ref,version).data,'base64').toString('utf8')
  })
  const unsubscribeEvents = eventBus.subscribe(event => {
    if (event.kind === 'agent') resources.observe(event.payload)
    if (event.kind === 'session' && event.payload.type === 'session.removed') resources.remove(event.payload.sessionId)
    if (event.kind === 'agent') memory.observe(event.payload)
    if (!nodes.connected()) return
    if (event.kind === 'settings') nodes.publish('settings')
    if (event.kind === 'bot' || event.kind === 'workspace' || event.kind === 'session' || (event.kind === 'agent' &&
          /^(session\.|turn\.|approval\.|agent\.|config\.)/.test(event.payload.event.type))) notifyNodes()
  })
  let taskVersions = ''
  function cleanupAttachments() {
    try { storage.attachments.cleanup() } catch (error) { console.error('Chat attachment cleanup failed', error) }
  }
  cleanupAttachments()
  const attachmentTimer = setInterval(cleanupAttachments, 3600000)
  attachmentTimer.unref()
  const taskTimer = setInterval(() => {
    if (available('task') && nodes.connected()) {
      const versions = tasks.list().map(t => t.id + ':' + t.version).join(',')
      if (versions !== taskVersions) { taskVersions = versions; nodes.publish('tasks') }
    }
    tick()
  }, 1500)
  taskTimer.unref()
  const dispatcher = createRpcDispatcher({
    interactions,
    readResource: resources.load,
    async manageMemory(input) {
      const { bot, action, name = 'MEMORY.md' } = input
      if (input.sessionId) {
        const id = input.sessionId
        const session = sessionService.getSession(id)
        const { path, task } = memoryScope(id)
        if (!session || session.management !== 'active' || !path || task?.archived)
          throw Error('A current project session is required')
        const identity = await notes.identify(path)
        if (memoryScope(id).path !== path) throw Error('Project changed')
        if (action !== 'search' && (interactions.pending(id) || tasks.readOnly(id) || tasks.reviewing(id)))
          throw Error('Memory changes are unavailable during discussion or review')
        const source = [session.botId ?? session.createdByBotId, id, task && 'Task ' + task.id].filter(Boolean).join(' / ')
        return notes.agentTopic(notes.locate(paths.harborHome, identity), source, input)
      }
      const record = bot && botService.get(bot)
      if (bot && !record) throw Error('Bot unavailable')
      if (input.workspace === '__harbor_bots__') throw Error('Select a project')
      const lib = record ? {dir: record.homePath, root: record.homePath}
        : notes.locate(paths.harborHome, await notes.identify(projectRoot(input.workspace!)),
            action === 'associate' ? input.associate : undefined)
      if (action === 'search') return {...notes.inspect(lib), results: notes.search(lib, input.text ?? '')}
      if (action === 'lock' || action === 'unlock' || action === 'restore')
        notes.manageTopic(lib, name, input.version ?? '', action, input.revision)
      if (action === 'enable' || action === 'disable') notes.enable(lib, action === 'enable')
      if (action === 'save' || action === 'delete') {
        if (bot && name === 'MEMORY.md') {
          if (action === 'delete' || !input.version) throw Error('Invalid Bot memory update')
          const result = await botService.setMemory({botId:bot, memoryMarkdown:input.text, expectedMemoryHash:input.version})
          if (!result.ok) throw Error(result.error.message)
        } else {
          notes.edit(lib, name, input.version ?? '', action === 'delete' ? null : input.text!)
          if (bot) await botService.getMemory(bot)
        }
      }
      return notes.inspect(lib, action === 'delete' ? 'MEMORY.md' : name)
    },
    attachments: storage.attachments,
    plugins: control.request,
    admitBusiness: admit,
    queues: storage.queues,
    queueTurn: id => {
      const start = storage.latestAgentEvent(id, 'turn.started')
      const end = storage.latestAgentEvent(id, 'turn.finished')
      return {
        seq: start?.seq ?? 0,
        outcome: start?.event.type === 'turn.started' && end?.event.type === 'turn.finished' &&
          start.seq < end.seq && start.event.turnId === end.event.turnId ? end.event.outcome : undefined
      }
    },
    defaults: storage.defaults,
    modelOptions: kind => readModelOptions(agentRegistry, kind),
    tasks,
    workers, notifications,
    guardWorker: (command, args) => guardedCommand(command, args, {
      HARBOR_REVIEW_ROOTS: JSON.stringify(workspaceService.list().map(w => w.path))
    }),
    diagnostics,
    onNodeRequest: nodes.request,
    onNodeDisconnect: nodes.disconnect,
    onLanRequest: (method, params) => lan.request(method, params),
    ptyRuntime,
    workspaceService,
    sessionService,
    agentSupervisor,
    botService,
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

  lan = createLanService({
    attachments: storage.attachments,
    dataDir: paths.dataDir, bootId, handler: dispatcher.handler,
    workspaceRoots: () => workspaceService.list().map(ws => ws.path),
    changed: () => eventBus.publish({ kind: 'lan', payload: { type: 'lan.changed' } }),
    loopbackOnly: options.lanLoopbackOnly, distDir: options.frontendDistDir
  })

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
      nodes.close()
      releases.close()
      business?.close()
      const activeWs = wsServer
      const activeUnix = unixServer
      wsServer = null
      unixServer = null

      await Promise.allSettled([
        lan.close(),
        activeWs ? activeWs.close() : Promise.resolve(),
        activeUnix ? activeUnix.close() : Promise.resolve()
      ])

      clearInterval(taskTimer)
      clearInterval(attachmentTimer)
      tasks.close()
      interactions.close()
      dispatcher.dispose()
      workers.close()
      botSync.dispose()
      await agentSupervisor.dispose(preserveHosted ? { preserveHosted: true } : undefined).catch(() => {})
      sessionService.dispose()
      await ptyRuntime.dispose(preserveHosted ? { preserveHosted: true } : undefined).catch(() => {})
      if (preserveHosted) {
        await processHost.prepareHandover().catch(() => {})
        await processHost.dispose().catch(() => {})
      } else {
        await processHost.shutdown().catch(() => {})
      }
      diagnostics.dispose()
      storage.close()
      await removeOwnPidFile(paths.pidPath, bootId)
    })()

    return shutdownPromise
  }

  const getServerInfo = (): Readonly<Record<string, unknown>> => ({
    chatAttachments: true,
    canManageLan: true,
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
      host: wsHost,
      port: wsPort,
      allowedOrigins,
      token,
      handler: dispatcher.handler,
      getServerInfo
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
      token,
      handler: dispatcher.handler,
      getServerInfo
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

    await nodes.restore().catch(() => console.error('Node listener unavailable'))
    await lan.restore()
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
