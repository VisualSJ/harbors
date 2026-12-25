import { realpath, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  ADAPTER_API_VERSION,
  createHarborError,
  CUSTOM_ADAPTER_ID_REGEX,
  err,
  evaluateAdapterCompatibility,
  HARBOR_VERSION,
  isBuiltinAgentKind,
  MAX_HARBOR_AGENT_PACKAGE_BYTES,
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
  type AgentsIndexV1,
  type IAgentAdapter,
  type IAgentDetector,
  type IAgentRegistry,
  type IHookBridge,
  type IStructuredAgentSession,
  type Result,
  type StructuredAgentAttachOptions,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import { createAcpAdapter } from '../../acp-adapter/index.js'
import { createAntigravityAdapter } from '../../antigravity-adapter/index.js'
import { createClaudeAdapter } from '../../claude-adapter/index.js'
import { createCodexAdapter } from '../../codex-adapter/index.js'
import { createGenericPtyAdapter } from '../../generic-pty-adapter/index.js'
import { createHookBridge } from '../../hook-bridge/index.js'
import {
  computeAgentPluginsFingerprint,
  decodeHarborAgentPackage,
  downloadVerifiedOnlinePackage,
  evaluateOnlineAgentUpdates,
  fetchVerifiedAgentsIndex,
  installHarborAgentPackageToDirectory,
  loadAgentPluginsFromDirectory,
  probeExecutableOnPath,
  readAgentLinksFile,
  validateAgentPluginFolder,
  writeAgentLinksFileAtomic,
  type AgentPluginDriverFactories,
  type AgentPluginLoadResult,
  type LoadAgentPluginsOptions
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

const BASELINE_ACP_ADAPTER = createAcpAdapter()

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
      const resolveActiveAcp = (): IAgentAdapter =>
        registry.getAdapter('acp') ?? BASELINE_ACP_ADAPTER

      return {
        kind: manifest.kind,
        supportsStructured: true,
        manifest,
        async spawnStructured(
          options: StructuredAgentSpawnOptions
        ): Promise<Result<IStructuredAgentSession>> {
          const activeAcp = resolveActiveAcp()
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
          const activeAcp = resolveActiveAcp()
          const attachFn = activeAcp.attachStructured ?? BASELINE_ACP_ADAPTER.attachStructured!
          const delegatedOptions = {
            ...options,
            targetAgentKind: manifest.kind,
            targetSupportsResume: manifest.supportsResume === true
          } as StructuredAgentAttachOptions
          const res = await attachFn(delegatedOptions)
          if (!res.ok) return res
          return ok(wrapDelegatedAcpSession(res.value, manifest.kind))
        }
      }
    },
    createPty: (manifest: AgentAdapterManifest) => createGenericPtyAdapter(manifest)
  }
}

export function createAgentRegistry(options?: AgentRegistryOptions): IAgentRegistry {
  const adapters = new Map<AgentKind, IAgentAdapter>()
  const builtinBaselines = new Map<AgentKind, IAgentAdapter>()
  const generations = new Map<AgentKind, number>()
  const changeListeners = new Set<(notice: AdapterChangeNotice) => void>()

  const builtins: readonly IAgentAdapter[] = [
    createAntigravityAdapter(),
    createCodexAdapter(),
    createClaudeAdapter(),
    createAcpAdapter(),
    createGenericPtyAdapter('generic')
  ]

  for (const adapter of builtins) {
    builtinBaselines.set(adapter.kind, adapter)
    adapters.set(adapter.kind, adapter)
    generations.set(adapter.kind, 1)
  }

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
            kind: otherKind,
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
          return {
            ...adapter.manifest,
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
  readonly pluginDataRootDir?: string
  readonly hostApiVersion?: string
  readonly minSupportedMajor?: number
  readonly harborVersion?: string
  readonly onlineRegistryUrl?: string
  readonly onlineTrustedPublicKeys?: readonly string[]
  readonly importModule?: (moduleUrl: string) => Promise<Record<string, unknown>>
  readonly onLog?: (level: 'info' | 'warn' | 'error', pluginId: string, message: string) => void
}

export interface IAgentPluginManager {
  readonly agentsDir: string
  readonly linksFilePath: string
  readonly pluginDataRootDir: string
  ensureFresh(): Promise<AgentPluginLoadResult>
  reload(): Promise<AgentPluginLoadResult>
  getRejected(): readonly AgentPluginDiagnostic[]
  getLinkedDirs(): Promise<readonly string[]>
  snapshot(canManageLocal: boolean): Promise<AgentPluginsResult>
  reloadSnapshot(canManageLocal: boolean): Promise<AgentPluginsResult>
  installLink(targetPath: string, canManageLocal: boolean): Promise<Result<AgentPluginsResult>>
  installPackage(packageBase64: string, canManageLocal: boolean): Promise<Result<AgentPluginsResult>>
  checkUpdates(canManageLocal: boolean, registryUrl?: string): Promise<Result<AgentPluginsResult>>
  installOnline(
    pluginId: string,
    canManageLocal: boolean,
    registryUrl?: string
  ): Promise<Result<AgentPluginsResult>>
  uninstall(
    pluginIdOrPath: string,
    canManageLocal: boolean,
    options?: { readonly purgeData?: boolean }
  ): Promise<Result<AgentPluginsResult>>
}

const MAX_PACKAGE_BASE64_CHARS = Math.ceil((MAX_HARBOR_AGENT_PACKAGE_BYTES * 4) / 3) + 1024

export function createAgentPluginManager(options: AgentPluginManagerOptions): IAgentPluginManager {
  const agentsDir = path.resolve(options.agentsDir)
  const linksFilePath = path.resolve(
    options.linksFilePath ?? path.join(path.dirname(agentsDir), 'agent-links.json')
  )
  const pluginDataRootDir = path.resolve(
    options.pluginDataRootDir ?? path.resolve(agentsDir, '../../data/plugins')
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
  const managedKinds = new Set<AgentKind>()
  let scanPromise: Promise<AgentPluginLoadResult> | null = null
  let insideRefreshHook = false

  async function performScan(
    forceReload: boolean,
    onlyTargetKindOrDir?: string
  ): Promise<AgentPluginLoadResult> {
    const currentFp = await computeAgentPluginsFingerprint(agentsDir, linksFilePath)
    if (!forceReload && lastFingerprint !== null && currentFp === lastFingerprint) {
      return lastResult
    }
    if (forceReload) {
      reloadGen += 1
    }
    const linkedDirs = await readAgentLinksFile(linksFilePath)
    const result = await loadAgentPluginsFromDirectory(agentsDir, {
      linkedDirs,
      pluginDataRootDir,
      hostApiVersion,
      minSupportedMajor,
      harborVersion,
      reloadGen,
      drivers,
      importModule: options.importModule,
      onLog: options.onLog
    })

    const nextKinds = new Set<AgentKind>(result.loaded.map((a) => a.kind))
    for (const oldKind of managedKinds) {
      if (!nextKinds.has(oldKind)) {
        registry.unregister(oldKind)
      }
    }
    managedKinds.clear()
    for (const adapter of result.loaded) {
      const existing = registry.getAdapter(adapter.kind)
      const isTargeted =
        !onlyTargetKindOrDir ||
        adapter.kind === onlyTargetKindOrDir ||
        (adapter.manifest.pluginDir !== undefined &&
          path.resolve(adapter.manifest.pluginDir) === path.resolve(onlyTargetKindOrDir))
      if (
        !isTargeted &&
        existing &&
        existing.manifest.pluginDir &&
        existing.manifest.pluginDir === adapter.manifest.pluginDir &&
        existing.manifest.version === adapter.manifest.version
      ) {
        // Dispose duplicate newly-loaded instance if any and preserve existing active instance
        await adapter.dispose?.()
        managedKinds.add(existing.kind)
        continue
      }
      registry.register(adapter)
      managedKinds.add(adapter.kind)
    }

    lastResult = result
    lastFingerprint = await computeAgentPluginsFingerprint(agentsDir, linksFilePath)
    return result
  }

  function scheduleScan(
    forceReload: boolean,
    onlyTargetKindOrDir?: string
  ): Promise<AgentPluginLoadResult> {
    const next = (scanPromise ?? Promise.resolve(lastResult)).then(
      () => performScan(forceReload, onlyTargetKindOrDir),
      () => performScan(forceReload, onlyTargetKindOrDir)
    )
    scanPromise = next.finally(() => {
      if (scanPromise === next) {
        scanPromise = null
      }
    })
    return next
  }

  const refreshable = registry as RefreshableAgentRegistry
  refreshable.setRefreshHook?.(async () => {
    if (insideRefreshHook) return
    insideRefreshHook = true
    try {
      await scheduleScan(false)
    } finally {
      insideRefreshHook = false
    }
  })

  async function buildSnapshot(canManageLocal: boolean): Promise<AgentPluginsResult> {
    insideRefreshHook = true
    let catalog: readonly AgentCatalogEntry[]
    try {
      catalog = await registry.catalog()
    } finally {
      insideRefreshHook = false
    }
    const linkedDirs = await readAgentLinksFile(linksFilePath)
    const updates =
      lastVerifiedIndex !== null
        ? evaluateOnlineAgentUpdates(lastVerifiedIndex, catalog, {
            hostApiVersion,
            minSupportedMajor,
            harborVersion
          })
        : undefined
    return {
      catalog,
      rejected: lastResult.rejected,
      agentsDir,
      linkedDirs,
      hostApiVersion,
      harborVersion,
      canManageLocal,
      ...(updates ? { updates } : {})
    }
  }

  async function purgePluginDataDirIfRequested(
    pluginId: string,
    purgeData: boolean | undefined
  ): Promise<void> {
    if (!purgeData || !CUSTOM_ADAPTER_ID_REGEX.test(pluginId)) return
    const targetDataDir = path.resolve(pluginDataRootDir, pluginId)
    const rootPrefix = pluginDataRootDir.endsWith(path.sep)
      ? pluginDataRootDir
      : pluginDataRootDir + path.sep
    if (targetDataDir.startsWith(rootPrefix) && targetDataDir !== pluginDataRootDir) {
      await rm(targetDataDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async function installDecodedPackageAndActivate(
    pkg: import('@harbor/contracts').HarborAgentPackageV1,
    canManageLocal: boolean
  ): Promise<Result<AgentPluginsResult>> {
    await scheduleScan(false)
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

    const destDir = path.join(agentsDir, pluginId)
    const rollbackDir = path.join(agentsDir, `.rollback-${pluginId}-${randomUUID()}`)
    let hadPreviousManaged = false
    try {
      await rename(destDir, rollbackDir)
      hadPreviousManaged = true
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        return err(
          createHarborError(
            'INTERNAL',
            `备份旧版插件目录失败：${cause instanceof Error ? cause.message : String(cause)}`
          )
        )
      }
    }

    const installed = await installHarborAgentPackageToDirectory(agentsDir, pkg, {
      hostApiVersion,
      minSupportedMajor,
      harborVersion
    })
    if (!installed.ok) {
      if (hadPreviousManaged) {
        await rename(rollbackDir, destDir).catch(() => {})
      }
      return installed
    }

    await scheduleScan(true, pluginId)
    const rejectedDiag = lastResult.rejected.find((r) => r.id === pluginId || r.pluginDir === destDir)
    if (rejectedDiag) {
      await rm(destDir, { recursive: true, force: true }).catch(() => {})
      if (hadPreviousManaged) {
        await rename(rollbackDir, destDir).catch(() => {})
      }
      await scheduleScan(true, pluginId)
      return err(
        createHarborError('INVALID_ARGUMENT', rejectedDiag.message, {
          diagnostic: rejectedDiag as unknown as Record<string, unknown>
        })
      )
    }

    if (hadPreviousManaged) {
      await rm(rollbackDir, { recursive: true, force: true }).catch(() => {})
    }
    return ok(await buildSnapshot(canManageLocal))
  }

  return {
    agentsDir,
    linksFilePath,
    pluginDataRootDir,

    ensureFresh(): Promise<AgentPluginLoadResult> {
      return scheduleScan(false)
    },

    reload(): Promise<AgentPluginLoadResult> {
      return scheduleScan(true)
    },

    getRejected(): readonly AgentPluginDiagnostic[] {
      return lastResult.rejected
    },

    getLinkedDirs(): Promise<readonly string[]> {
      return readAgentLinksFile(linksFilePath)
    },

    async snapshot(canManageLocal: boolean): Promise<AgentPluginsResult> {
      await scheduleScan(false)
      return buildSnapshot(canManageLocal)
    },

    async reloadSnapshot(canManageLocal: boolean): Promise<AgentPluginsResult> {
      await scheduleScan(true)
      return buildSnapshot(canManageLocal)
    },

    async installLink(
      targetPath: string,
      canManageLocal: boolean
    ): Promise<Result<AgentPluginsResult>> {
      if (!canManageLocal) {
        return err(createHarborError('UNAUTHORIZED', '仅本机管理员可挂载本地插件开发目录'))
      }
      const trimmed = targetPath.trim()
      if (!trimmed) {
        return err(createHarborError('INVALID_ARGUMENT', '请提供本地 Adapter 文件夹路径'))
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
        return err(
          createHarborError(
            'INVALID_ARGUMENT',
            `目录 "${absDir}" 已位于受管插件目录 ${agentsDir} 内，无需添加外部链接；点击“重新扫描”即可加载`
          )
        )
      }

      await scheduleScan(false)
      const validated = await validateAgentPluginFolder(absDir, {
        pluginSource: 'linked',
        pluginDataRootDir,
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
      await scheduleScan(true, absDir)
      return ok(await buildSnapshot(canManageLocal))
    },

    async installPackage(
      packageBase64: string,
      canManageLocal: boolean
    ): Promise<Result<AgentPluginsResult>> {
      if (!canManageLocal) {
        return err(createHarborError('UNAUTHORIZED', '仅本机或全信任设备可安装 Agent 插件包'))
      }
      const trimmed = packageBase64.trim()
      if (!trimmed) {
        return err(createHarborError('INVALID_ARGUMENT', '请提供非空的 .harbor-agent 插件包载荷'))
      }
      if (trimmed.length > MAX_PACKAGE_BASE64_CHARS) {
        return err(
          createHarborError('INVALID_ARGUMENT', '插件包体积超出 4 MiB 安全上限')
        )
      }
      const bytes = Buffer.from(trimmed, 'base64')
      const decoded = decodeHarborAgentPackage(bytes, { requireSignature: false })
      if (!decoded.ok) return decoded

      return installDecodedPackageAndActivate(decoded.value, canManageLocal)
    },

    async checkUpdates(
      canManageLocal: boolean,
      registryUrl?: string
    ): Promise<Result<AgentPluginsResult>> {
      if (!canManageLocal) {
        return err(createHarborError('UNAUTHORIZED', '仅本机或全信任设备可检查线上插件更新'))
      }
      await scheduleScan(false)
      const fetched = await fetchVerifiedAgentsIndex({
        registryUrl: registryUrl ?? options.onlineRegistryUrl,
        trustedPublicKeyPems: options.onlineTrustedPublicKeys
      })
      if (!fetched.ok) return fetched

      lastVerifiedIndex = fetched.value.index
      return ok(await buildSnapshot(canManageLocal))
    },

    async installOnline(
      pluginId: string,
      canManageLocal: boolean,
      registryUrl?: string
    ): Promise<Result<AgentPluginsResult>> {
      if (!canManageLocal) {
        return err(createHarborError('UNAUTHORIZED', '仅本机或全信任设备可执行线上插件热更'))
      }
      const trimmedId = pluginId.trim()
      if (!CUSTOM_ADAPTER_ID_REGEX.test(trimmedId)) {
        return err(createHarborError('INVALID_ARGUMENT', `无效的插件 ID "${pluginId}"`))
      }

      await scheduleScan(false)
      const fetched = await fetchVerifiedAgentsIndex({
        registryUrl: registryUrl ?? options.onlineRegistryUrl,
        trustedPublicKeyPems: options.onlineTrustedPublicKeys
      })
      if (!fetched.ok) return fetched
      lastVerifiedIndex = fetched.value.index

      const entry = fetched.value.index.plugins.find((p) => p.id === trimmedId)
      if (!entry) {
        return err(
          createHarborError('NOT_FOUND', `线上插件源中未找到适配器 "${trimmedId}"`)
        )
      }

      const compat = evaluateAdapterCompatibility({
        adapterApiVersion: entry.adapterApiVersion,
        minHarborVersion: entry.minHarborVersion,
        hostApiVersion,
        minSupportedMajor,
        harborVersion
      })
      if (!compat.compatible) {
        return err(createHarborError('INVALID_ARGUMENT', compat.message))
      }

      const downloaded = await downloadVerifiedOnlinePackage(entry, {
        trustedPublicKeyPems: options.onlineTrustedPublicKeys
      })
      if (!downloaded.ok) return downloaded

      return installDecodedPackageAndActivate(downloaded.value, canManageLocal)
    },

    async uninstall(
      pluginIdOrPath: string,
      canManageLocal: boolean,
      uninstallOptions?: { readonly purgeData?: boolean }
    ): Promise<Result<AgentPluginsResult>> {
      if (!canManageLocal) {
        return err(createHarborError('UNAUTHORIZED', '仅本机或全信任设备可卸载或重置 Agent 插件'))
      }
      const target = pluginIdOrPath.trim()
      if (!target) {
        return err(createHarborError('INVALID_ARGUMENT', '请提供要移除的插件 ID 或目录路径'))
      }

      await scheduleScan(false)
      const currentLinks = await readAgentLinksFile(linksFilePath)
      const resolvedAsPath = path.isAbsolute(target) ? path.resolve(target) : null

      const loadedPlugin = registry
        .listManifests()
        .find(
          (m) =>
            Boolean(m.pluginDir) &&
            (m.kind === target ||
              (resolvedAsPath !== null && m.pluginDir && path.resolve(m.pluginDir) === resolvedAsPath))
        )
      const rejectedPlugin = lastResult.rejected.find(
        (r) =>
          r.id === target ||
          (resolvedAsPath !== null && path.resolve(r.pluginDir) === resolvedAsPath)
      )

      const matchedId = loadedPlugin?.kind ?? rejectedPlugin?.id ?? (CUSTOM_ADAPTER_ID_REGEX.test(target) ? target : undefined)
      const matchedDir = loadedPlugin?.pluginDir ?? rejectedPlugin?.pluginDir
      const matchedSource = loadedPlugin?.pluginSource ?? rejectedPlugin?.pluginSource

      if (!matchedDir && !(resolvedAsPath && currentLinks.includes(resolvedAsPath))) {
        if (isBuiltinAgentKind(target)) {
          return err(
            createHarborError(
              'INVALID_ARGUMENT',
              `内置核心适配器 "${target}" 当前未安装热更覆盖版本，不可卸载内置基线`
            )
          )
        }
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
        await scheduleScan(true, matchedId ?? dirToUnlink)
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
        await scheduleScan(true, matchedId)
        return ok(await buildSnapshot(canManageLocal))
      }

      return err(createHarborError('NOT_FOUND', `未找到自定义 Agent 适配器 "${target}"`))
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
    for (const { name, levels } of models) {
      if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(name)) continue
      if (!Array.isArray(levels)) continue
      result.push({
        name,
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
  for (const { kind, modelInput, supportsStructured } of registry.listManifests()) {
    if (selected && selected !== kind) continue
    if (!supportsStructured || (modelInput !== 'text' && modelInput !== 'catalog')) continue
    const adapter = registry.getAdapter(kind)
    if (!adapter) continue
    const catalog = modelInput === 'catalog' ? readCatalog(adapter, selected === kind && adapter.modelsOnDemand === true) : Promise.resolve([])
    options.push(catalog.then((models) => ({ kind, input: modelInput, models, ...(adapter.modelsOnDemand && { onDemand: true }) })))
  }
  return Promise.all(options)
}
