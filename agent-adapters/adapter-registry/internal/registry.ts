import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { readdir, realpath, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  ADAPTER_API_VERSION,
  createHarborError,
  err,
  evaluateAdapterCompatibility,
  evaluateOnlineAgentUpdates,
  HARBOR_VERSION,
  isValidAdapterId,
  matchCliCompatibilityProfile,
  MAX_HARBOR_AGENT_PACKAGE_BASE64_CHARS,
  MIN_SUPPORTED_ADAPTER_API_MAJOR,
  ok,
  type AdapterChangeNotice,
  type AgentAdapterManifest,
  type AgentCatalogEntry,
  type AgentEvent,
  type AgentKind,
  type AgentModelOptions,
  type AgentPluginDiagnostic,
  type AgentPluginsResult,
  type PluginTransfer,
  type AgentPluginsParams,
  type IAgentAdapter,
  type AgentsIndexV1,
  type IAgentDetector,
  type IAgentRegistry,
  type IHookBridge,
  type IStructuredAgentSession,
  type Result,
  type StructuredAgentAttachOptions,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import { probeCliVersion } from '../../event-normalizer/index.js'
import { createHookBridge } from '../../hook-bridge/index.js'
import {
  computeAgentPluginsFingerprint,
  decodeHarborAgentPackage,
  installHarborAgentPackageToDirectory,
  loadAgentPluginsFromDirectory,
  probeExecutableOnPath,
  readAgentLinksFile,
  resolveDefaultPluginDataRootDir,
  validateAgentPluginFolder,
  downloadVerifiedOnlinePackage,
  fetchVerifiedAgentsIndex,
  writeAgentLinksFileAtomic,
  type AgentPluginDriverFactories,
  type AgentPluginLoadResult,
  type LoadAgentPluginsOptions,
  type ReusablePluginAdapterEntry
} from '../../plugin-loader/index.js'
import { createProcessDetector } from '../../process-detector/index.js'

export interface AgentRegistryOptions {
  readonly extraAdapters?: readonly IAgentAdapter[]
  readonly detector?: IAgentDetector
  readonly hookBridge?: IHookBridge
  readonly env?: NodeJS.ProcessEnv
}

interface RefreshableAgentRegistry extends IAgentRegistry {
  setRefreshHook?(hook: (() => Promise<void>) | undefined): void
  ensureFresh?(): Promise<void>
}

function wrapDelegatedAcpSession(
  inner: IStructuredAgentSession,
  pluginKind: AgentKind
): IStructuredAgentSession {
  return {
    ...inner,
    agentKind: pluginKind,
    onEvent(listener: (event: AgentEvent) => void): () => void {
      return inner.onEvent((event) => {
        if (
          (event.type === 'agent.detected' || event.type === 'agent.exited') &&
          event.agentKind !== pluginKind
        ) {
          listener({ ...event, agentKind: pluginKind })
          return
        }
        listener(event)
      })
    }
  }
}

export function createRegistryBoundDrivers(registry: IAgentRegistry): AgentPluginDriverFactories {
  return {
    createAcp(manifest: AgentAdapterManifest): IAgentAdapter {
      return {
        kind: manifest.kind,
        supportsStructured: true,
        manifest,
        async spawnStructured(
          options: StructuredAgentSpawnOptions
        ): Promise<Result<IStructuredAgentSession>> {
          const activeAcp = registry.getAdapter('acp')
          if (!activeAcp || activeAcp.manifest.driver === 'acp') {
            return err(createHarborError('UNAVAILABLE', '请先在当前主机安装 ACP Agent 插件'))
          }
          const delegatedOptions = {
            ...options,
            commandOverride: options.commandOverride ?? manifest.defaultCommand,
            argsOverride: options.argsOverride ?? [...(manifest.defaultArgs ?? [])],
            targetAgentKind: manifest.kind,
            targetSupportsResume: manifest.supportsResume === true,
            targetDisplayName: manifest.displayName,
            targetInstallHint: manifest.installHint
          } as StructuredAgentSpawnOptions
          const res = await activeAcp.spawnStructured(delegatedOptions)
          if (!res.ok) return res
          return ok(wrapDelegatedAcpSession(res.value, manifest.kind))
        },
        async attachStructured(
          options: StructuredAgentAttachOptions
        ): Promise<Result<IStructuredAgentSession>> {
          const activeAcp = registry.getAdapter('acp')
          if (!activeAcp || activeAcp.manifest.driver === 'acp') {
            return err(createHarborError('UNAVAILABLE', '请先在当前主机安装 ACP Agent 插件'))
          }
          if (!activeAcp.attachStructured) {
            return err(createHarborError('UNAVAILABLE', '当前 ACP Agent 插件不支持重新连接'))
          }
          const delegatedOptions = {
            ...options,
            targetAgentKind: manifest.kind,
            targetSupportsResume: manifest.supportsResume === true
          } as StructuredAgentAttachOptions
          const res = await activeAcp.attachStructured(delegatedOptions)
          if (!res.ok) return res
          return ok(wrapDelegatedAcpSession(res.value, manifest.kind))
        }
      }
    }
  }
}

export function createAgentRegistry(options?: AgentRegistryOptions): IAgentRegistry {
  const adapters = new Map<AgentKind, IAgentAdapter>()
  const builtinBaselines = new Map<AgentKind, IAgentAdapter>()
  const generations = new Map<AgentKind, number>()
  const changeListeners = new Set<(notice: AdapterChangeNotice) => void>()

  if (options?.extraAdapters !== undefined) {
    for (const adapter of options.extraAdapters) {
      if (adapter.manifest.source === 'builtin') {
        builtinBaselines.set(adapter.kind, adapter)
      }
      adapters.set(adapter.kind, adapter)
      generations.set(adapter.kind, 1)
    }
  }

  const emitChange = (
    kind: AgentKind,
    reason: AdapterChangeNotice['reason'],
    previousAdapter: IAgentAdapter | undefined,
    nextAdapter: IAgentAdapter | undefined
  ): void => {
    const nextGen = (generations.get(kind) ?? 0) + 1
    generations.set(kind, nextGen)
    const notice: AdapterChangeNotice = {
      kind,
      generation: nextGen,
      reason,
      previousAdapter,
      nextAdapter
    }
    for (const listener of changeListeners) {
      listener(notice)
    }

    // When the built-in `acp` engine hot-updates or restores to baseline,
    // propagate a generation bump to all zero-code `driver === "acp"` plugins
    // so idle/running delegated sessions drain seamlessly onto the new ACP runtime.
    if (kind === 'acp') {
      for (const [otherKind, otherAdapter] of adapters.entries()) {
        if (otherKind !== 'acp' && otherAdapter.manifest.driver === 'acp') {
          const depGen = (generations.get(otherKind) ?? 0) + 1
          generations.set(otherKind, depGen)
          const depNotice: AdapterChangeNotice = {
            kind,
            generation: depGen,
            reason: 'updated',
            previousAdapter: otherAdapter,
            nextAdapter: otherAdapter
          }
          for (const listener of changeListeners) {
            listener(depNotice)
          }
        }
      }
    }
  }

  const detector = options?.detector ?? createProcessDetector()
  const hookBridge = options?.hookBridge ?? createHookBridge()
  const probeEnv = options?.env
  let refreshHook: (() => Promise<void>) | undefined

  const registry: RefreshableAgentRegistry = {
    setRefreshHook(hook) {
      refreshHook = hook
    },

    async ensureFresh() {
      if (refreshHook) {
        await refreshHook()
      }
    },

    getAdapter(kind: AgentKind): IAgentAdapter | undefined {
      return adapters.get(kind)
    },

    getGeneration(kind: AgentKind): number {
      return generations.get(kind) ?? 0
    },

    onAdapterChanged(listener: (notice: AdapterChangeNotice) => void): () => void {
      changeListeners.add(listener)
      return () => {
        changeListeners.delete(listener)
      }
    },

    listKinds(): readonly AgentKind[] {
      return Array.from(adapters.keys())
    },

    listManifests(): readonly AgentAdapterManifest[] {
      return Array.from(adapters.values(), (adapter) => adapter.manifest)
    },

    async catalog(): Promise<readonly AgentCatalogEntry[]> {
      if (refreshHook) {
        await refreshHook()
      }
      const currentAdapters = Array.from(adapters.values())
      return Promise.all(
        currentAdapters.map(async (adapter): Promise<AgentCatalogEntry> => {
          const baseline = builtinBaselines.get(adapter.kind)
          const hasOverride = baseline !== undefined && adapter !== baseline
          const resolvedBinaryPath = adapter.resolveBinary
            ? await adapter.resolveBinary(probeEnv)
            : await probeExecutableOnPath(adapter.manifest.defaultCommand, probeEnv)
          const cliCompat = adapter.manifest.cliCompatibility
          const detectedCliVersion =
            resolvedBinaryPath !== null && cliCompat
              ? await probeCliVersion(resolvedBinaryPath, { env: probeEnv })
              : undefined
          const matchedProfile =
            cliCompat && detectedCliVersion
              ? matchCliCompatibilityProfile(cliCompat, detectedCliVersion)
              : null
          const effortLevels = (adapter.effortLevels ?? adapter.manifest.effortLevels)?.filter(
            (lvl): lvl is string => typeof lvl === 'string' && /^[a-z_]{1,32}$/.test(lvl)
          )
          return {
            ...adapter.manifest,
            ...(effortLevels?.length ? { effortLevels } : {}),
            ...(baseline !== undefined
              ? {
                  source: 'builtin' as const,
                  builtinVersion: baseline.manifest.version,
                  hasOverride
                }
              : {}),
            ...(adapter.safetyCapabilities?.enforce
              ? { supportedSafetyModes: adapter.safetyCapabilities.supportedModes }
              : {}),
            ...(adapter.nativeLaunchModes?.length
              ? { nativeLaunchModes: adapter.nativeLaunchModes }
              : {}),
            ...(cliCompat !== undefined
              ? {
                  detectedCliVersion: detectedCliVersion ?? null,
                  matchedCliProfileId: matchedProfile?.id ?? null
                }
              : {}),
            installed: resolvedBinaryPath !== null,
            resolvedBinaryPath
          }
        })
      )
    },

    register(adapter: IAgentAdapter): void {
      const prev = adapters.get(adapter.kind)
      if (prev === adapter) return
      adapters.set(adapter.kind, adapter)
      emitChange(adapter.kind, prev ? 'updated' : 'registered', prev, adapter)
    },

    unregister(kind: AgentKind): boolean {
      const prev = adapters.get(kind)
      if (!prev) return false
      const baseline = builtinBaselines.get(kind)
      if (baseline !== undefined) {
        if (prev === baseline) {
          return false
        }
        adapters.set(kind, baseline)
        emitChange(kind, 'restored_builtin', prev, baseline)
        return true
      }
      adapters.delete(kind)
      emitChange(kind, 'unregistered', prev, undefined)
      return true
    },

    detector,
    hookBridge
  }

  return registry
}

export async function loadAgentPluginsIntoRegistry(
  registry: IAgentRegistry,
  pluginDir: string,
  options?: Omit<LoadAgentPluginsOptions, 'drivers'>
): Promise<AgentPluginLoadResult> {
  const result = await loadAgentPluginsFromDirectory(pluginDir, {
    ...options,
    drivers: createRegistryBoundDrivers(registry)
  })
  for (const adapter of result.loaded) {
    registry.register(adapter)
  }
  return result
}

export interface AgentPluginManagerOptions {
  readonly registry: IAgentRegistry
  readonly agentsDir: string
  readonly linksFilePath?: string
  readonly dataRootDir?: string
  readonly pluginDataRootDir?: string
  readonly hostApiVersion?: string
  readonly minSupportedMajor?: number
  readonly harborVersion?: string
  readonly onlineRegistryUrl?: string
  readonly fetchImpl?: typeof fetch
  readonly importModule?: (moduleUrl: string) => Promise<Record<string, unknown>>
  readonly onLog?: (level: 'info' | 'warn' | 'error', pluginId: string, message: string) => void
}

export interface IAgentPluginManager {
  readonly agentsDir: string
  readonly linksFilePath: string
  readonly dataRootDir: string
  readonly pluginDataRootDir: string
  ensureFresh(): Promise<AgentPluginLoadResult>
  reload(): Promise<AgentPluginLoadResult>
  getRejected(): readonly AgentPluginDiagnostic[]
  getLinkedDirs(): Promise<readonly string[]>
  snapshot(canManageLocal: boolean, progressOnly?: boolean): Promise<AgentPluginsResult>
  reloadSnapshot(canManageLocal: boolean): Promise<AgentPluginsResult>
  reloadExisting(): Promise<Result<AgentPluginsResult>>
  installLink(targetPath: string, canManageLocal: boolean): Promise<Result<AgentPluginsResult>>
  installPackage(packageBase64: string, canManageLocal: boolean): Promise<Result<AgentPluginsResult>>
  checkUpdates(canManageLocal: boolean, registryUrl?: string): Promise<Result<AgentPluginsResult>>
  installOnline(
    pluginId: string,
    canManageLocal: boolean,
    registryUrl?: string,
    expectedPackage?: AgentPluginsParams['expectedPackage']
  ): Promise<Result<AgentPluginsResult>>
  uninstall(
    pluginIdOrPath: string,
    canManageLocal: boolean,
    options?: { readonly purgeData?: boolean }
  ): Promise<Result<AgentPluginsResult>>
}

const STALE_TEMP_DIR_PREFIXES = ['.staging-', '.backup-', '.rollback-'] as const

export function createAgentPluginManager(options: AgentPluginManagerOptions): IAgentPluginManager {
  const agentsDir = path.resolve(options.agentsDir)
  const linksFilePath = path.resolve(
    options.linksFilePath ?? path.join(path.dirname(agentsDir), 'agent-links.json')
  )
  const dataRootDir = resolveDefaultPluginDataRootDir(
    agentsDir,
    options.dataRootDir ?? options.pluginDataRootDir
  )
  const hostApiVersion = options.hostApiVersion ?? ADAPTER_API_VERSION
  const minSupportedMajor = options.minSupportedMajor ?? MIN_SUPPORTED_ADAPTER_API_MAJOR
  const harborVersion = options.harborVersion ?? HARBOR_VERSION
  const { registry } = options
  const drivers = createRegistryBoundDrivers(registry)

  let lastFingerprint: string | null = null
  let lastResult: AgentPluginLoadResult = { loaded: [], errors: [], rejected: [] }
  let lastVerifiedIndex: AgentsIndexV1 | null = null
  let reloadGen = 0
  let cleanedStaleTempDirs = false
  const managedKinds = new Set<AgentKind>()
  const loadedFingerprints = new Map<AgentKind, string>()
  const loadedDirs = new Map<AgentKind, string>()

  let mutationQueue: Promise<unknown> = Promise.resolve()
  const exclusiveContext = new AsyncLocalStorage<boolean>()

  function runExclusive<T>(task: () => Promise<T>): Promise<T> {
    if (exclusiveContext.getStore() === true) {
      return task()
    }
    const execute = (): Promise<T> => exclusiveContext.run(true, task)
    const next = mutationQueue.then(execute, execute)
    mutationQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  async function safeDisposeAdapter(adapter: IAgentAdapter): Promise<void> {
    try {
      await Promise.resolve(adapter.dispose?.())
    } catch (cause) {
      options.onLog?.(
        'warn',
        adapter.kind,
        `Adapter dispose failed: ${cause instanceof Error ? cause.message : String(cause)}`
      )
    }
  }

  async function cleanupStaleTempDirsOnce(): Promise<void> {
    if (cleanedStaleTempDirs) return
    cleanedStaleTempDirs = true
    let entries: import('node:fs').Dirent[] = []
    try {
      entries = await readdir(agentsDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (STALE_TEMP_DIR_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) {
        await rm(path.join(agentsDir, entry.name), { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  async function performScan(
    forceReload: boolean,
    onlyTargetKindOrDir?: string
  ): Promise<AgentPluginLoadResult> {
    await cleanupStaleTempDirsOnce()
    const currentFp = await computeAgentPluginsFingerprint(agentsDir, linksFilePath)
    if (!forceReload && lastFingerprint !== null && currentFp === lastFingerprint) {
      return lastResult
    }
    reloadGen += 1

    const resolvedTarget =
      onlyTargetKindOrDir && (path.isAbsolute(onlyTargetKindOrDir) || onlyTargetKindOrDir.includes(path.sep))
        ? path.resolve(onlyTargetKindOrDir)
        : undefined

    const reusableAdaptersByDir = new Map<string, ReusablePluginAdapterEntry>()
    for (const kind of managedKinds) {
      const existing = registry.getAdapter(kind)
      const prevFp = loadedFingerprints.get(kind)
      const prevDir = loadedDirs.get(kind)
      if (!existing || !prevFp || !prevDir) continue
      const isForceTargeted =
        forceReload &&
        (!onlyTargetKindOrDir ||
          kind === onlyTargetKindOrDir ||
          (resolvedTarget !== undefined && prevDir === resolvedTarget))
      if (!isForceTargeted) {
        reusableAdaptersByDir.set(prevDir, {
          fingerprint: prevFp,
          adapter: existing
        })
      }
    }

    const linkedDirs = await readAgentLinksFile(linksFilePath)
    const result = await loadAgentPluginsFromDirectory(agentsDir, {
      linkedDirs,
      dataRootDir,
      hostApiVersion,
      minSupportedMajor,
      harborVersion,
      reloadGen,
      drivers,
      reusableAdaptersByDir,
      importModule: options.importModule,
      onLog: options.onLog
    })

    const nextKinds = new Set<AgentKind>(result.loaded.map((a) => a.kind))
    for (const oldKind of managedKinds) {
      if (!nextKinds.has(oldKind)) {
        loadedFingerprints.delete(oldKind)
        loadedDirs.delete(oldKind)
        exclusiveContext.exit(() => {
          registry.unregister(oldKind)
        })
      }
    }
    managedKinds.clear()

    for (const adapter of result.loaded) {
      const existing = registry.getAdapter(adapter.kind)
      const nextDir =
        result.dirsByKind?.get(adapter.kind) ??
        (adapter.manifest.pluginDir ? path.resolve(adapter.manifest.pluginDir) : undefined)
      const nextFp = result.fingerprints?.get(adapter.kind)

      if (existing === adapter) {
        managedKinds.add(adapter.kind)
        if (nextFp) loadedFingerprints.set(adapter.kind, nextFp)
        if (nextDir) loadedDirs.set(adapter.kind, nextDir)
        continue
      }

      const isForceTargeted =
        forceReload &&
        (!onlyTargetKindOrDir ||
          adapter.kind === onlyTargetKindOrDir ||
          (resolvedTarget !== undefined && nextDir === resolvedTarget))

      if (
        !isForceTargeted &&
        existing &&
        nextFp !== undefined &&
        loadedFingerprints.get(adapter.kind) === nextFp &&
        nextDir !== undefined &&
        loadedDirs.get(adapter.kind) === nextDir
      ) {
        await safeDisposeAdapter(adapter)
        managedKinds.add(existing.kind)
        continue
      }

      exclusiveContext.exit(() => {
        registry.register(adapter)
      })
      managedKinds.add(adapter.kind)
      if (nextFp) loadedFingerprints.set(adapter.kind, nextFp)
      if (nextDir) loadedDirs.set(adapter.kind, nextDir)
    }

    lastResult = result
    lastFingerprint = await computeAgentPluginsFingerprint(agentsDir, linksFilePath)
    return result
  }

  const refreshable = registry as RefreshableAgentRegistry
  refreshable.setRefreshHook?.(async () => {
    await runExclusive(() => performScan(false))
  })

  // Network I/O runs concurrently. Only the final activation takes the registry lock.
  const transfers = new Map<string, PluginTransfer>()
  function transferSnapshot() {
    return Array.from(transfers.values())
  }

  async function trackTransfer(
    id: string,
    run: (report: (phase: PluginTransfer['phase'], received?: number, total?: number) => void) =>
      Promise<Result<AgentPluginsResult>>
  ): Promise<Result<AgentPluginsResult>> {
    const current = transfers.get(id)
    if (current && current.phase !== 'failed' && current.phase !== 'done') {
      return err(createHarborError('CONFLICT', '该插件任务正在进行中'))
    }
    const report = (phase: PluginTransfer['phase'], received?: number, total?: number) => {
      transfers.set(id, { id, phase, received, total })
    }
    report('checking')
    let result: Result<AgentPluginsResult>
    try {
      result = await run(report)
    } catch (cause) {
      result = err(createHarborError('INTERNAL', cause instanceof Error ? cause.message : String(cause)))
    }
    const final: PluginTransfer = result.ok ? { id, phase: 'done' } :
      { id, phase: 'failed', error: result.error.message }
    transfers.set(id, final)
    setTimeout(() => {
      if (transfers.get(id) === final) transfers.delete(id)
    }, 60_000).unref()
    return result.ok ? ok({ ...result.value, transfers: transferSnapshot() }) : result
  }

  let checkedAt: string | undefined
  let lastManagedSnapshot: AgentPluginsResult | undefined
  async function buildSnapshot(canManageLocal: boolean): Promise<AgentPluginsResult> {
    const catalog = await registry.catalog()
    const linkedDirs = await readAgentLinksFile(linksFilePath)
    const updates =
      lastVerifiedIndex !== null
        ? evaluateOnlineAgentUpdates(lastVerifiedIndex, catalog, {
            hostApiVersion,
            minSupportedMajor,
            harborVersion
          })
        : undefined
    const snapshot = {
      catalog,
      rejected: lastResult.rejected,
      agentsDir,
      linkedDirs,
      hostApiVersion,
      harborVersion,
      canManageLocal,
      ...(canManageLocal ? { transfers: transferSnapshot() } : {}),
      ...(updates ? { updates, checkedAt } : {})
    }
    if (canManageLocal) lastManagedSnapshot = snapshot
    return snapshot
  }

  async function purgePluginDataDirIfRequested(
    pluginId: string,
    purgeData: boolean | undefined
  ): Promise<void> {
    if (!purgeData || !isValidAdapterId(pluginId)) return
    const targetDataDir = path.resolve(dataRootDir, pluginId)
    const rootPrefix = dataRootDir.endsWith(path.sep) ? dataRootDir : dataRootDir + path.sep
    if (targetDataDir.startsWith(rootPrefix) && targetDataDir !== dataRootDir) {
      await rm(targetDataDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async function installDecodedPackageAndActivateUnlocked(
    pkg: import('@harbor/contracts').HarborAgentPackageV1,
    canManageLocal: boolean
  ): Promise<Result<AgentPluginsResult>> {
    await performScan(false)
    const pluginId = pkg.manifest.id
    const existingAdapter = registry.getAdapter(pluginId)
    if (existingAdapter?.manifest.pluginSource === 'linked' && existingAdapter.manifest.pluginDir) {
      return err(
        createHarborError(
          'CONFLICT',
          `插件 id "${pluginId}" 当前已挂载本地开发目录 (${existingAdapter.manifest.pluginDir})，请先移除本地挂载后再安装插件包`
        )
      )
    }

    const installed = await installHarborAgentPackageToDirectory(agentsDir, pkg, {
      hostApiVersion,
      minSupportedMajor,
      harborVersion,
      keepBackup: true
    })
    if (!installed.ok) {
      return installed
    }

    const { destDir, backupDir } = installed.value
    await performScan(true, pluginId)
    const rejectedDiag = lastResult.rejected.find(
      (r) => r.id === pluginId || path.resolve(r.pluginDir) === destDir
    )
    if (rejectedDiag) {
      const failedDir = path.join(agentsDir, `.rollback-${pluginId}-${randomUUID()}`)
      await rename(destDir, failedDir).catch(() => {})
      if (backupDir) {
        await rename(backupDir, destDir).catch(() => {})
      }
      await rm(failedDir, { recursive: true, force: true }).catch(() => {})
      await performScan(true, pluginId)
      return err(
        createHarborError('INVALID_ARGUMENT', rejectedDiag.message, {
          diagnostic: rejectedDiag as unknown as Record<string, unknown>
        })
      )
    }

    if (backupDir) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    }
    return ok({ ...await buildSnapshot(canManageLocal), installedPluginId: pluginId })
  }

  return {
    agentsDir,
    linksFilePath,
    dataRootDir,
    pluginDataRootDir: dataRootDir,

    ensureFresh(): Promise<AgentPluginLoadResult> {
      return runExclusive(() => performScan(false))
    },

    reload(): Promise<AgentPluginLoadResult> {
      return runExclusive(() => performScan(true))
    },

    getRejected(): readonly AgentPluginDiagnostic[] {
      return lastResult.rejected
    },

    getLinkedDirs(): Promise<readonly string[]> {
      return runExclusive(() => readAgentLinksFile(linksFilePath))
    },

    snapshot(canManageLocal: boolean, progressOnly?: boolean): Promise<AgentPluginsResult> {
      // Polling must not probe CLI binaries or wait behind the activation lock.
      if (progressOnly && canManageLocal && lastManagedSnapshot &&
          transferSnapshot().some(task => task.phase !== 'done' && task.phase !== 'failed')) {
        return Promise.resolve({ ...lastManagedSnapshot, transfers: transferSnapshot() })
      }
      return runExclusive(async () => {
        await performScan(false)
        return buildSnapshot(canManageLocal)
      })
    },

    reloadExisting(): Promise<Result<AgentPluginsResult>> {
      return runExclusive(async () => {
        // Compare with the last scan inside the same lock used for installs and reloads.
        if (lastFingerprint === null ||
            lastFingerprint !== await computeAgentPluginsFingerprint(agentsDir, linksFilePath)) {
          return err(createHarborError('CONFLICT', '适配器目录有变化，请先在工作台检查并刷新'))
        }
        await performScan(true)
        return ok(await buildSnapshot(false))
      })
    },

    reloadSnapshot(canManageLocal: boolean): Promise<AgentPluginsResult> {
      return runExclusive(async () => {
        await performScan(true)
        return buildSnapshot(canManageLocal)
      })
    },

    installLink(
      targetPath: string,
      canManageLocal: boolean
    ): Promise<Result<AgentPluginsResult>> {
      if (!canManageLocal) {
        return Promise.resolve(
          err(createHarborError('UNAUTHORIZED', '仅本机管理员可挂载本地插件开发目录'))
        )
      }
      const trimmed = targetPath.trim()
      if (!trimmed) {
        return Promise.resolve(
          err(createHarborError('INVALID_ARGUMENT', '请提供本地 Adapter 文件夹路径'))
        )
      }
      const expanded =
        trimmed === '~'
          ? homedir()
          : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
            ? path.join(homedir(), trimmed.slice(2))
            : trimmed
      const absDir = path.resolve(expanded)
      const agentsPrefix = agentsDir.endsWith(path.sep) ? agentsDir : agentsDir + path.sep
      if (absDir === agentsDir || absDir.startsWith(agentsPrefix)) {
        return Promise.resolve(
          err(
            createHarborError(
              'INVALID_ARGUMENT',
              `目录 "${absDir}" 已位于受管插件目录 ${agentsDir} 内，无需添加外部链接；点击“重新扫描”即可加载`
            )
          )
        )
      }

      return runExclusive(async () => {
        await performScan(false)
        const validated = await validateAgentPluginFolder(absDir, {
          pluginSource: 'linked',
          dataRootDir,
          executeEntry: false,
          hostApiVersion,
          minSupportedMajor,
          harborVersion,
          reloadGen: reloadGen + 1,
          drivers,
          importModule: options.importModule,
          onLog: options.onLog
        })
        if (!validated.ok) {
          return err(
            createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
              diagnostic: validated.diagnostic as unknown as Record<string, unknown>
            })
          )
        }

        const existingAdapter = registry.getAdapter(validated.manifest.kind)
        if (
          existingAdapter &&
          existingAdapter.manifest.pluginDir &&
          path.resolve(existingAdapter.manifest.pluginDir) !== absDir
        ) {
          return err(
            createHarborError(
              'CONFLICT',
              `插件 id "${validated.manifest.kind}" 与已加载的适配器 (${existingAdapter.manifest.pluginDir}) 冲突`
            )
          )
        }

        const currentLinks = await readAgentLinksFile(linksFilePath)
        if (!currentLinks.includes(absDir)) {
          await writeAgentLinksFileAtomic(linksFilePath, [...currentLinks, absDir])
        }
        await performScan(true, absDir)
        return ok({ ...await buildSnapshot(canManageLocal), installedPluginId: validated.manifest.kind })
      })
    },

    installPackage(
      packageBase64: string,
      canManageLocal: boolean
    ): Promise<Result<AgentPluginsResult>> {
      if (!canManageLocal) {
        return Promise.resolve(
          err(createHarborError('UNAUTHORIZED', '仅本机或全信任设备可安装 Agent 插件包'))
        )
      }
      const trimmed = packageBase64.trim()
      if (!trimmed) {
        return Promise.resolve(
          err(createHarborError('INVALID_ARGUMENT', '请提供非空的 .harbor-agent 插件包载荷'))
        )
      }
      if (trimmed.length > MAX_HARBOR_AGENT_PACKAGE_BASE64_CHARS) {
        return Promise.resolve(
          err(createHarborError('INVALID_ARGUMENT', '插件包体积超出 2 MiB 安全上限'))
        )
      }
      const bytes = Buffer.from(trimmed, 'base64')
      const decoded = decodeHarborAgentPackage(bytes)
      if (!decoded.ok) return Promise.resolve(decoded)

      return runExclusive(() =>
        installDecodedPackageAndActivateUnlocked(decoded.value, canManageLocal)
      )
    },

    async checkUpdates(
      canManageLocal: boolean,
      registryUrl?: string
    ): Promise<Result<AgentPluginsResult>> {
      if (!canManageLocal && registryUrl !== undefined) {
        return err(createHarborError('UNAUTHORIZED', '会话只能检查默认源更新'))
      }
      return trackTransfer('', async report => {
        const fetched = await fetchVerifiedAgentsIndex({
          onRetry: () => report('retrying'),
          registryUrl: registryUrl ?? options.onlineRegistryUrl,
          fetchImpl: options.fetchImpl
        })
        if (!fetched.ok) return fetched

        return runExclusive(async () => {
          if (canManageLocal) await performScan(false)
          lastVerifiedIndex = fetched.value.index
          checkedAt = new Date().toISOString()
          return ok(await buildSnapshot(canManageLocal))
        })
      })
    },

    async installOnline(
      pluginId: string,
      canManageLocal: boolean,
      registryUrl?: string,
      expectedPackage?: AgentPluginsParams['expectedPackage']
    ): Promise<Result<AgentPluginsResult>> {
      if (!canManageLocal) {
        return err(createHarborError('UNAUTHORIZED', '仅本机或全信任设备可执行线上插件热更'))
      }
      const trimmedId = pluginId.trim()
      if (!isValidAdapterId(trimmedId)) {
        return err(createHarborError('INVALID_ARGUMENT', `无效的插件 ID "${pluginId}"`))
      }

      return trackTransfer(trimmedId, async report => {
        const fetched = await fetchVerifiedAgentsIndex({
          onRetry: () => report('retrying'),
          registryUrl: registryUrl ?? options.onlineRegistryUrl,
          fetchImpl: options.fetchImpl
        })
        if (!fetched.ok) return fetched

        const entry = fetched.value.index.plugins.find((p) => p.id === trimmedId)
        if (!entry) {
          await runExclusive(async () => {
            lastVerifiedIndex = fetched.value.index
          })
          return err(
            createHarborError('NOT_FOUND', `线上插件源中未找到适配器 "${trimmedId}"`)
          )
        }

        if (expectedPackage && (entry.version !== expectedPackage.version ||
            entry.sha256 !== expectedPackage.sha256 || entry.downloadUrl !== expectedPackage.downloadUrl)) {
          return err(createHarborError('CONFLICT', '线上插件版本、来源或内容已变化，请重新检查并确认安装'))
        }
        const compat = evaluateAdapterCompatibility({
          adapterApiVersion: entry.adapterApiVersion,
          minHarborVersion: entry.minHarborVersion,
          hostApiVersion,
          minSupportedMajor,
          harborVersion
        })
        if (!compat.compatible) {
          await runExclusive(async () => {
            lastVerifiedIndex = fetched.value.index
          })
          return err(createHarborError('INVALID_ARGUMENT', compat.message))
        }

        report('downloading', 0, entry.size)
        const downloaded = await downloadVerifiedOnlinePackage(entry, {
          onRetry: () => report('retrying'),
          onBytes: received => report('downloading', received, entry.size),
          onVerify: () => report('verifying'),
          allowLoopback: fetched.value.allowLoopback,
          fetchImpl: options.fetchImpl
        })
        if (!downloaded.ok) {
          await runExclusive(async () => {
            lastVerifiedIndex = fetched.value.index
          })
          return downloaded
        }

        report('installing')
        return runExclusive(async () => {
          lastVerifiedIndex = fetched.value.index
          return installDecodedPackageAndActivateUnlocked(downloaded.value, canManageLocal)
        })
      })
    },

    uninstall(
      pluginIdOrPath: string,
      canManageLocal: boolean,
      uninstallOptions?: { readonly purgeData?: boolean }
    ): Promise<Result<AgentPluginsResult>> {
      if (!canManageLocal) {
        return Promise.resolve(
          err(createHarborError('UNAUTHORIZED', '仅本机或全信任设备可卸载或重置 Agent 插件'))
        )
      }
      const target = pluginIdOrPath.trim()
      if (!target) {
        return Promise.resolve(
          err(createHarborError('INVALID_ARGUMENT', '请提供要移除的插件 ID 或目录路径'))
        )
      }

      return runExclusive(async () => {
        await performScan(false)
        const currentLinks = await readAgentLinksFile(linksFilePath)
        const resolvedAsPath = path.isAbsolute(target) ? path.resolve(target) : null

        const loadedPlugin = registry
          .listManifests()
          .find(
            (m) =>
              Boolean(m.pluginDir) &&
              (m.kind === target ||
                (resolvedAsPath !== null &&
                  m.pluginDir &&
                  path.resolve(m.pluginDir) === resolvedAsPath))
          )
        const rejectedPlugin = lastResult.rejected.find(
          (r) =>
            r.id === target ||
            (resolvedAsPath !== null && path.resolve(r.pluginDir) === resolvedAsPath)
        )

        const matchedId =
          loadedPlugin?.kind ??
          rejectedPlugin?.id ??
          (isValidAdapterId(target) ? target : undefined)
        const matchedDir = loadedPlugin?.pluginDir ?? rejectedPlugin?.pluginDir
        const matchedSource = loadedPlugin?.pluginSource ?? rejectedPlugin?.pluginSource

        if (!matchedDir && !(resolvedAsPath && currentLinks.includes(resolvedAsPath))) {
          return err(createHarborError('NOT_FOUND', `未找到自定义 Agent 适配器 "${target}"`))
        }

        if (
          matchedSource === 'linked' ||
          (matchedDir && currentLinks.includes(path.resolve(matchedDir))) ||
          (resolvedAsPath && currentLinks.includes(resolvedAsPath))
        ) {
          const dirToUnlink = matchedDir ? path.resolve(matchedDir) : resolvedAsPath!
          const updatedLinks = currentLinks.filter((d) => d !== dirToUnlink)
          await writeAgentLinksFileAtomic(linksFilePath, updatedLinks)
          if (matchedId) {
            await purgePluginDataDirIfRequested(matchedId, uninstallOptions?.purgeData)
          }
          await performScan(true, matchedId ?? dirToUnlink)
          return ok(await buildSnapshot(canManageLocal))
        }

        if (matchedDir && (matchedSource === 'managed' || matchedSource === 'single-file')) {
          const agentsReal = await realpath(agentsDir).catch(() => agentsDir)
          const targetReal = await realpath(matchedDir).catch(() => path.resolve(matchedDir))
          const prefix = agentsReal.endsWith(path.sep) ? agentsReal : agentsReal + path.sep
          if (!targetReal.startsWith(prefix) || targetReal === agentsReal) {
            return err(createHarborError('UNSAFE_PATH', '拒绝删除受管插件目录以外的路径'))
          }
          await rm(matchedDir, { recursive: true, force: true })
          if (matchedId) {
            await purgePluginDataDirIfRequested(matchedId, uninstallOptions?.purgeData)
          }
          await performScan(true, matchedId)
          return ok(await buildSnapshot(canManageLocal))
        }

        return err(createHarborError('NOT_FOUND', `未找到自定义 Agent 适配器 "${target}"`))
      })
    }
  }
}

async function readCatalog(adapter: IAgentAdapter, discover: boolean): Promise<AgentModelOptions['models']> {
  if (!adapter.listModels) return []
  let timeout: NodeJS.Timeout | undefined
  try {
    const models = await Promise.race([
      adapter.listModels(discover),
      new Promise<[]>((resolve) => {
        timeout = setTimeout(() => resolve([]), discover ? 16000 : 2000)
      })
    ])
    const result: AgentModelOptions['models'] = []
    for (const { name, levels, speeds } of models) {
      if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(name)) continue
      if (!Array.isArray(levels)) continue
      result.push({
        name,
        ...(speeds?.length ? { speeds: speeds.filter(v => /^[a-z_]{1,32}$/.test(v)) } : {}),
        levels: levels.filter((level) => typeof level === 'string' && /^[a-z_]{1,32}$/.test(level))
      })
      if (result.length === 128) break
    }
    return result
  } catch {
    // An unavailable catalog must not prevent editing other settings.
    return []
  } finally {
    clearTimeout(timeout)
  }
}

export async function readModelOptions(
  registry: IAgentRegistry,
  selected?: string
): Promise<AgentModelOptions[]> {
  await (registry as RefreshableAgentRegistry).ensureFresh?.()
  const options: Promise<AgentModelOptions>[] = []
  for (const manifest of registry.listManifests()) {
    const { kind, supportsStructured } = manifest
    if (selected && selected !== kind) continue
    const adapter = registry.getAdapter(kind)
    if (!adapter || !supportsStructured) continue
    const declaredSpeed = (adapter.speedLevels ?? manifest.speedLevels)?.filter(
      level => typeof level === 'string' && /^[a-z_]{1,32}$/.test(level)
    )
    const declaredEffort = (adapter.effortLevels ?? manifest.effortLevels)?.filter(
      (level): level is string => typeof level === 'string' && /^[a-z_]{1,32}$/.test(level)
    )
    const modelInput =
      manifest.modelInput === 'text' || manifest.modelInput === 'catalog'
        ? manifest.modelInput
        : declaredEffort?.length
          ? 'text'
          : undefined
    if (!modelInput) continue
    const catalog =
      modelInput === 'catalog'
        ? readCatalog(adapter, selected === kind && adapter.modelsOnDemand === true)
        : Promise.resolve([])
    options.push(
      catalog.then((models) => ({
        kind,
        input: modelInput,
        models,
        ...(declaredSpeed?.length ? { speedLevels: [...declaredSpeed] } : {}),
        ...(declaredEffort?.length ? { effortLevels: [...declaredEffort] } : {}),
        ...(adapter.modelsOnDemand && { onDemand: true })
      }))
    )
  }
  return Promise.all(options)
}
