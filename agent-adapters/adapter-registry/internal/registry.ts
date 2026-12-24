import { readFile, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  ADAPTER_API_VERSION,
  createHarborError,
  err,
  HARBOR_VERSION,
  isBuiltinAgentKind,
  ok,
  type AgentAdapterManifest,
  type AgentCatalogEntry,
  type AgentKind,
  type AgentModelOptions,
  type AgentPluginDiagnostic,
  type AgentPluginsResult,
  type IAgentAdapter,
  type IAgentDetector,
  type IAgentRegistry,
  type IHookBridge,
  type Result
} from '@harbor/contracts'
import { createAcpAdapter } from '../../acp-adapter/index.js'
import { createAntigravityAdapter } from '../../antigravity-adapter/index.js'
import { createClaudeAdapter } from '../../claude-adapter/index.js'
import { createCodexAdapter } from '../../codex-adapter/index.js'
import { createGenericPtyAdapter } from '../../generic-pty-adapter/index.js'
import { createHookBridge } from '../../hook-bridge/index.js'
import {
  computeAgentPluginsFingerprint,
  computeFolderPluginSha256,
  loadAgentPluginsFromDirectory,
  probeExecutableOnPath,
  readAgentLinksFile,
  readTrustedPluginsFile,
  validateAgentPluginFolder,
  writeAgentLinksFileAtomic,
  writeTrustedPluginsFileAtomic,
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

const DEFAULT_DRIVERS: AgentPluginDriverFactories = {
  createAcp: (manifest) => createAcpAdapter(manifest),
  createPty: (manifest) => createGenericPtyAdapter(manifest)
}

export function createAgentRegistry(options?: AgentRegistryOptions): IAgentRegistry {
  const adapters = new Map<AgentKind, IAgentAdapter>()

  const builtins: readonly IAgentAdapter[] = [
    createAntigravityAdapter(),
    createCodexAdapter(),
    createClaudeAdapter(),
    createAcpAdapter(),
    createGenericPtyAdapter('generic')
  ]

  for (const adapter of builtins) {
    adapters.set(adapter.kind, adapter)
  }

  if (options?.extraAdapters !== undefined) {
    for (const adapter of options.extraAdapters) {
      adapters.set(adapter.kind, adapter)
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
          const resolvedBinaryPath = adapter.resolveBinary
            ? await adapter.resolveBinary(probeEnv)
            : await probeExecutableOnPath(adapter.manifest.defaultCommand, probeEnv)
          return {
            ...adapter.manifest,
            ...(adapter.safetyCapabilities?.enforce ? { supportedSafetyModes: adapter.safetyCapabilities.supportedModes } : {}),
            ...(adapter.nativeLaunchModes?.length ? { nativeLaunchModes: adapter.nativeLaunchModes } : {}),
            installed: resolvedBinaryPath !== null,
            resolvedBinaryPath
          }
        })
      )
    },

    register(adapter: IAgentAdapter): void {
      if (isBuiltinAgentKind(adapter.kind) && adapters.get(adapter.kind)?.manifest.source === 'builtin') {
        if (adapter.manifest.source === 'plugin') {
          return
        }
      }
      adapters.set(adapter.kind, adapter)
    },

    unregister(kind: AgentKind): boolean {
      if (isBuiltinAgentKind(kind) && adapters.get(kind)?.manifest.source === 'builtin') {
        return false
      }
      return adapters.delete(kind)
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
    drivers: DEFAULT_DRIVERS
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
  readonly trustedPluginsPath?: string
  readonly hostApiVersion?: string
  readonly harborVersion?: string
  readonly importModule?: (moduleUrl: string) => Promise<Record<string, unknown>>
  readonly onLog?: (level: 'info' | 'warn' | 'error', pluginId: string, message: string) => void
}

export interface IAgentPluginManager {
  readonly agentsDir: string
  readonly linksFilePath: string
  ensureFresh(): Promise<AgentPluginLoadResult>
  reload(): Promise<AgentPluginLoadResult>
  getRejected(): readonly AgentPluginDiagnostic[]
  getLinkedDirs(): Promise<readonly string[]>
  snapshot(canManageLocal: boolean): Promise<AgentPluginsResult>
  reloadSnapshot(canManageLocal: boolean): Promise<AgentPluginsResult>
  installLink(targetPath: string, canManageLocal: boolean): Promise<Result<AgentPluginsResult>>
  uninstall(pluginIdOrPath: string, canManageLocal: boolean): Promise<Result<AgentPluginsResult>>
}

export function createAgentPluginManager(options: AgentPluginManagerOptions): IAgentPluginManager {
  const agentsDir = path.resolve(options.agentsDir)
  const linksFilePath = path.resolve(
    options.linksFilePath ?? path.join(path.dirname(agentsDir), 'agent-links.json')
  )
  const trustedPluginsPath = path.resolve(
    options.trustedPluginsPath ?? path.join(path.dirname(agentsDir), 'trusted-plugins.json')
  )
  const hostApiVersion = options.hostApiVersion ?? ADAPTER_API_VERSION
  const harborVersion = options.harborVersion ?? HARBOR_VERSION
  const { registry } = options

  let lastFingerprint: string | null = null
  let lastResult: AgentPluginLoadResult = { loaded: [], errors: [], rejected: [] }
  let reloadGen = 0
  const managedKinds = new Set<AgentKind>()
  let scanPromise: Promise<AgentPluginLoadResult> | null = null
  let insideRefreshHook = false

  async function performScan(forceReload: boolean): Promise<AgentPluginLoadResult> {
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
      trustedPluginsPath,
      hostApiVersion,
      harborVersion,
      reloadGen,
      drivers: DEFAULT_DRIVERS,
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
      registry.register(adapter)
      managedKinds.add(adapter.kind)
    }

    lastResult = result
    lastFingerprint = await computeAgentPluginsFingerprint(agentsDir, linksFilePath)
    return result
  }

  function scheduleScan(forceReload: boolean): Promise<AgentPluginLoadResult> {
    const next = (scanPromise ?? Promise.resolve(lastResult)).then(
      () => performScan(forceReload),
      () => performScan(forceReload)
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
    return {
      catalog,
      rejected: lastResult.rejected,
      agentsDir,
      linkedDirs,
      hostApiVersion,
      harborVersion,
      canManageLocal
    }
  }

  return {
    agentsDir,
    linksFilePath,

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
        executeEntry: false,
        requireTrust: false,
        trustedPluginsPath,
        hostApiVersion,
        harborVersion,
        reloadGen: reloadGen + 1,
        drivers: DEFAULT_DRIVERS,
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

      if (validated.manifest.driver === 'custom') {
        if (!canManageLocal) {
          return err(createHarborError('UNAUTHORIZED', '仅本机管理员可授权信任 custom 适配器'))
        }
        const manifestRaw = await readFile(path.join(absDir, 'adapter.json'), 'utf8')
        const parsedManifest = JSON.parse(manifestRaw) as { entry?: string }
        const entryRel = typeof parsedManifest.entry === 'string' && parsedManifest.entry.trim()
          ? parsedManifest.entry.trim()
          : './index.mjs'
        const entryBytes = await readFile(path.resolve(absDir, entryRel))
        const existingTrust = await readTrustedPluginsFile(trustedPluginsPath)
        if (!existingTrust.ok) {
          return err(createHarborError('INTERNAL', existingTrust.error))
        }
        await writeTrustedPluginsFileAtomic(trustedPluginsPath, {
          ...existingTrust.plugins,
          [validated.manifest.kind]: {
            sha256: computeFolderPluginSha256(manifestRaw, entryBytes),
            source: 'linked',
            trustedAt: new Date().toISOString()
          }
        })
      }

      const currentLinks = await readAgentLinksFile(linksFilePath)
      if (!currentLinks.includes(absDir)) {
        await writeAgentLinksFileAtomic(linksFilePath, [...currentLinks, absDir])
      }
      await scheduleScan(true)
      return ok(await buildSnapshot(canManageLocal))
    },

    async uninstall(
      pluginIdOrPath: string,
      canManageLocal: boolean
    ): Promise<Result<AgentPluginsResult>> {
      const target = pluginIdOrPath.trim()
      if (!target) {
        return err(createHarborError('INVALID_ARGUMENT', '请提供要移除的插件 ID 或目录路径'))
      }
      if (isBuiltinAgentKind(target)) {
        return err(createHarborError('INVALID_ARGUMENT', `内置核心适配器 "${target}" 不可卸载`))
      }

      await scheduleScan(false)
      const currentLinks = await readAgentLinksFile(linksFilePath)
      const resolvedAsPath = path.isAbsolute(target) ? path.resolve(target) : null

      // 1. Check linked external directories first
      const loadedPlugin = registry
        .listManifests()
        .find(
          (m) =>
            m.source === 'plugin' &&
            (m.kind === target ||
              (resolvedAsPath !== null && m.pluginDir && path.resolve(m.pluginDir) === resolvedAsPath))
        )
      const rejectedPlugin = lastResult.rejected.find(
        (r) =>
          r.id === target ||
          (resolvedAsPath !== null && path.resolve(r.pluginDir) === resolvedAsPath)
      )

      const matchedDir = loadedPlugin?.pluginDir ?? rejectedPlugin?.pluginDir
      const matchedSource = loadedPlugin?.pluginSource ?? rejectedPlugin?.pluginSource

      if (
        matchedSource === 'linked' ||
        (matchedDir && currentLinks.includes(path.resolve(matchedDir))) ||
        (resolvedAsPath && currentLinks.includes(resolvedAsPath))
      ) {
        const dirToUnlink = matchedDir ? path.resolve(matchedDir) : resolvedAsPath!
        const updatedLinks = currentLinks.filter((d) => d !== dirToUnlink)
        await writeAgentLinksFileAtomic(linksFilePath, updatedLinks)
        await scheduleScan(true)
        return ok(await buildSnapshot(canManageLocal))
      }

      // 2. Check managed directory (<agentsDir>/<folder> or single-file)
      if (matchedDir && (matchedSource === 'managed' || matchedSource === 'single-file')) {
        const agentsReal = await realpath(agentsDir).catch(() => agentsDir)
        const targetReal = await realpath(matchedDir).catch(() => path.resolve(matchedDir))
        const prefix = agentsReal.endsWith(path.sep) ? agentsReal : agentsReal + path.sep
        if (!targetReal.startsWith(prefix) || targetReal === agentsReal) {
          return err(createHarborError('UNSAFE_PATH', '拒绝删除受管插件目录以外的路径'))
        }
        await rm(matchedDir, { recursive: true, force: true })
        await scheduleScan(true)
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
