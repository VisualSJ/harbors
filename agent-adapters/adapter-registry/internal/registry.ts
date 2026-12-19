import type {
  AgentAdapterManifest,
  AgentModelOptions,
  AgentCatalogEntry,
  AgentKind,
  IAgentAdapter,
  IAgentDetector,
  IAgentRegistry,
  IHookBridge
} from '@harbor/contracts'
import { createAcpAdapter } from '../../acp-adapter/index.js'
import { createAntigravityAdapter } from '../../antigravity-adapter/index.js'
import { createClaudeAdapter } from '../../claude-adapter/index.js'
import { createCodexAdapter } from '../../codex-adapter/index.js'
import { createGenericPtyAdapter } from '../../generic-pty-adapter/index.js'
import { createHookBridge } from '../../hook-bridge/index.js'
import {
  loadAgentPluginsFromDirectory,
  probeExecutableOnPath,
  type AgentPluginLoadResult
} from '../../plugin-loader/index.js'
import { createProcessDetector } from '../../process-detector/index.js'

export interface AgentRegistryOptions {
  readonly extraAdapters?: readonly IAgentAdapter[]
  readonly detector?: IAgentDetector
  readonly hookBridge?: IHookBridge
  readonly env?: NodeJS.ProcessEnv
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

  return {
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
      const currentAdapters = Array.from(adapters.values())
      return Promise.all(
        currentAdapters.map(async (adapter): Promise<AgentCatalogEntry> => {
          const resolvedBinaryPath = adapter.resolveBinary
            ? await adapter.resolveBinary(probeEnv)
            : await probeExecutableOnPath(adapter.manifest.defaultCommand, probeEnv)
          return {
            ...adapter.manifest,
            installed: resolvedBinaryPath !== null,
            resolvedBinaryPath
          }
        })
      )
    },

    register(adapter: IAgentAdapter): void {
      adapters.set(adapter.kind, adapter)
    },

    unregister(kind: AgentKind): boolean {
      return adapters.delete(kind)
    },

    detector,
    hookBridge
  }
}

export async function loadAgentPluginsIntoRegistry(
  registry: IAgentRegistry,
  pluginDir: string
): Promise<AgentPluginLoadResult> {
  const result = await loadAgentPluginsFromDirectory(pluginDir)
  for (const adapter of result.loaded) {
    registry.register(adapter)
  }
  return result
}

async function readCatalog(adapter: IAgentAdapter): Promise<AgentModelOptions['models']> {
  if (!adapter.listModels) return []
  let timeout: NodeJS.Timeout | undefined
  try {
    const models = await Promise.race([
      adapter.listModels(),
      new Promise<[]>(resolve => { timeout = setTimeout(() => resolve([]), 2000) })
    ])
    const result: AgentModelOptions['models'] = []
    for (const { name, levels } of models) {
      if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(name)) continue
      if (!Array.isArray(levels)) continue
      result.push({ name, levels: levels.filter(level => typeof level === 'string' && /^[a-z_]{1,32}$/.test(level)) })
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

export async function readModelOptions(registry: IAgentRegistry, selected?: string): Promise<AgentModelOptions[]> {
  const options: Promise<AgentModelOptions>[] = []
  for (const { kind, modelInput, supportsStructured } of registry.listManifests()) {
    if (selected && selected !== kind) continue
    if (!supportsStructured || (modelInput !== 'text' && modelInput !== 'catalog')) continue
    const adapter = registry.getAdapter(kind)
    if (!adapter) continue
    const catalog = modelInput === 'catalog' ? readCatalog(adapter) : Promise.resolve([])
    options.push(catalog.then(models => ({ kind, input: modelInput, models })))
  }
  return Promise.all(options)
}
