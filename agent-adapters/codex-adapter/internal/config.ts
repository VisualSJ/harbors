import { spawn } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  enginePermissionChoices,
  matchCliCompatibilityProfile,
  normalizePermissionTier,
  type AgentCliCompatibility,
  type AgentConfigOption,
  type PermissionTier
} from '@harbor/contracts'
import { asRecord, asString, createLineParser, probeCliVersion } from '../../event-normalizer/index.js'
import { resolveCodexBinary } from './binary.js'

const fallback = 'cli-default'
const CODEX_MODE_CHOICES = enginePermissionChoices('codex')
const MODEL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const EFFORT_TOKEN_RE = /^[a-z_]{1,32}$/

export interface CodexCatalogModelEntry {
  readonly name: string
  readonly speeds?: readonly string[]
  readonly levels: readonly string[]
}

export interface CodexConfigController {
  readonly catalog: readonly CodexCatalogModelEntry[]
  options(): AgentConfigOption[]
  currentModel(): string | undefined
  currentSpeed(): string | undefined
  currentEffort(): string | undefined
  update(id: string, value: string): boolean
  mergeModels(entries: readonly CodexCatalogModelEntry[]): void
  args(): string[]
}

export function codexPermissionArgs(mode?: PermissionTier): readonly string[] {
  switch (mode) {
    case 'plan':
      return ['-c', 'sandbox_mode="read-only"']
    case 'default':
      return ['-c', 'approval_policy="on-request"']
    case 'accept-edits':
      return ['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="on-request"']
    case 'auto':
      return ['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"']
    case 'bypass':
      return ['--dangerously-bypass-approvals-and-sandbox']
    case undefined:
      return []
  }
}

export function codexModeOption(currentMode?: PermissionTier): AgentConfigOption {
  return {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: currentMode ?? 'default',
    options: CODEX_MODE_CHOICES
  }
}

export function parseCodexPermissionChoice(value: string): PermissionTier | undefined {
  return normalizePermissionTier(value, 'codex')
}

function speedsFor(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const ids = raw.map(v => typeof v === 'string' ? v : asString(asRecord(v)?.id))
  return [...new Set(ids.filter((id): id is string => !!id && EFFORT_TOKEN_RE.test(id) && id !== 'default'))]
}

export function parseAppServerModelListResult(rawResult: unknown): readonly CodexCatalogModelEntry[] {
  const rec = asRecord(rawResult)
  const rawData = Array.isArray(rec?.data) ? rec!.data : Array.isArray(rawResult) ? rawResult : []
  const speeds = new Map<string, string[]>()
  const models = new Map<string, string[]>()
  for (const rawItem of rawData) {
    const item = asRecord(rawItem)
    if (!item || item.hidden === true) continue
    const slug = (asString(item.model) ?? asString(item.id))?.trim()
    if (!slug || !MODEL_SLUG_RE.test(slug) || slug === fallback) continue
    const levels = new Set<string>()
    const rawEfforts = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts
      : Array.isArray(item.supported_reasoning_levels)
        ? item.supported_reasoning_levels
        : []
    for (const rawEff of rawEfforts) {
      const effRec = asRecord(rawEff)
      const eff = (asString(effRec?.reasoningEffort) ?? asString(effRec?.effort))?.trim()
      if (eff && EFFORT_TOKEN_RE.test(eff)) {
        levels.add(eff)
      }
    }
    speeds.set(slug, speedsFor(item.serviceTiers ?? item.additionalSpeedTiers))
    models.set(slug, [...levels])
    if (models.size >= 128) break
  }
  return [...models.entries()].map(([name, levels]) => ({ name, levels, ...(speeds.get(name)?.length ? { speeds: ['standard', ...speeds.get(name)!] } : {}) }))
}

export async function readLocalCodexModelsCache(
  home?: string
): Promise<readonly CodexCatalogModelEntry[]> {
  const file = join(home || join(homedir(), '.codex'), 'models_cache.json')
  const speeds = new Map<string, string[]>()
  const models = new Map<string, string[]>()
  try {
    if ((await stat(file)).size > 16 * 1024 * 1024) return []
    const data = asRecord(JSON.parse(await readFile(file, 'utf8')))
    if (!Array.isArray(data?.models)) return []
    for (const item of data.models) {
      const entry = asRecord(item)
      const slug = entry?.slug
      if (
        entry?.visibility !== 'list' ||
        typeof slug !== 'string' ||
        !MODEL_SLUG_RE.test(slug) ||
        slug === fallback
      ) {
        continue
      }
      const levels = new Set<string>()
      if (Array.isArray(entry.supported_reasoning_levels)) {
        for (const level of entry.supported_reasoning_levels) {
          const effort = asRecord(level)?.effort
          if (typeof effort === 'string' && EFFORT_TOKEN_RE.test(effort)) levels.add(effort)
        }
      }
      speeds.set(slug, speedsFor(entry.service_tiers ?? entry.additional_speed_tiers))
      models.set(slug, [...levels])
      if (models.size >= 128) break
    }
  } catch {
    return []
  }
  return [...models.entries()].map(([name, levels]) => ({ name, levels, ...(speeds.get(name)?.length ? { speeds: ['standard', ...speeds.get(name)!] } : {}) }))
}

export function createCodexConfigFromEntries(
  entries: readonly CodexCatalogModelEntry[],
  initialModel?: string,
  initialEffort?: string
): CodexConfigController | undefined {
  const speeds = new Map<string, string[]>()
  const models = new Map<string, string[]>()
  for (const item of entries) {
    speeds.set(item.name, [...(item.speeds ?? [])])
    if (!MODEL_SLUG_RE.test(item.name) || item.name === fallback) continue
    models.set(
      item.name,
      item.levels.filter((l) => EFFORT_TOKEN_RE.test(l))
    )
  }
  if (!models.size && !initialModel) return undefined
  if (initialModel && initialModel !== fallback && MODEL_SLUG_RE.test(initialModel) && !models.has(initialModel)) {
    models.set(initialModel, initialEffort && EFFORT_TOKEN_RE.test(initialEffort) ? [initialEffort] : [])
  }
  if (!models.size) return undefined

  let model = initialModel && models.has(initialModel) ? initialModel : fallback
  let effort =
    initialEffort &&
    initialEffort !== fallback &&
    EFFORT_TOKEN_RE.test(initialEffort) &&
    (model === fallback || (models.get(model) ?? []).includes(initialEffort))
      ? initialEffort
      : fallback

  let speed = fallback
  const availableSpeeds = () => model === fallback ? [...new Set([...speeds.values()].flat())] : speeds.get(model) ?? []
  const options = (): AgentConfigOption[] => {
    const allLevels =
      model !== fallback
        ? (models.get(model) ?? [])
        : [...new Set([...models.values()].flat())]
    const select = (
      id: string,
      name: string,
      currentValue: string,
      values: readonly string[]
    ): AgentConfigOption => ({
      id,
      name,
      currentValue,
      category: id,
      type: 'select',
      options: [{ value: fallback, name: 'CLI default' }, ...values.map((value) => ({ value, name: value }))]
    })
    const result = [select('model', 'Model', model, [...models.keys()])]
    if (allLevels.length) result.push(select('thought_level', 'Reasoning', effort, allLevels))
    if (availableSpeeds().length) result.push(select('speed', 'Speed', speed, availableSpeeds()))
    return result
  }

  return {
    get catalog() {
      return [...models.entries()].map(([name, levels]) => ({ name, levels, ...(speeds.get(name)?.length ? { speeds: speeds.get(name) } : {}) }))
    },
    options,
    currentModel: () => (model === fallback ? undefined : model),
    currentSpeed: () => speed === fallback ? undefined : speed,
    currentEffort: () => (effort === fallback ? undefined : effort),
    update(id: string, value: string) {
      if (!options().find((opt) => opt.id === id)?.options.some((choice) => choice.value === value)) {
        return false
      }
      if (id === 'model') {
        model = value
        if (!availableSpeeds().includes(speed)) speed = fallback
        const allowedLevels = model === fallback ? [...new Set([...models.values()].flat())] : (models.get(model) ?? [])
        if (effort !== fallback && !allowedLevels.includes(effort)) {
          effort = fallback
        }
      } else if (id === 'speed') {
        speed = value
      } else if (id === 'thought_level') {
        effort = value
      } else {
        return false
      }
      return true
    },
    mergeModels(nextEntries: readonly CodexCatalogModelEntry[]) {
      for (const item of nextEntries) {
        if (item.speeds) speeds.set(item.name, [...item.speeds])
        if (!MODEL_SLUG_RE.test(item.name) || item.name === fallback) continue
        models.set(
          item.name,
          item.levels.filter((l) => EFFORT_TOKEN_RE.test(l))
        )
      }
      if (model !== fallback) {
        const allowed = models.get(model) ?? []
        if (effort !== fallback && allowed.length > 0 && !allowed.includes(effort)) {
          effort = fallback
        }
      }
    },
    args() {
      const args: string[] = []
      if (model !== fallback) args.push('--model', model)
      if (effort !== fallback) args.push('--effort', effort)
      return args
    }
  }
}

// Use only names and effort identifiers from the CLI's own catalog. Never send
// model instructions, account data or arbitrary config keys to clients.
export async function codexConfig(
  home: string | undefined,
  initial?: string
): Promise<CodexConfigController | undefined> {
  const entries = await readLocalCodexModelsCache(home)
  if (!entries.length) return undefined
  return createCodexConfigFromEntries(entries, initial)
}

export async function queryCodexModelsViaAppServer(options: {
  readonly commandOverride?: string
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs?: number
}): Promise<readonly CodexCatalogModelEntry[]> {
  const env = options.env ?? process.env
  const resolved = await resolveCodexBinary({
    commandOverride: options.commandOverride,
    env
  })
  if (!resolved) return []

  const timeoutMs = options.timeoutMs ?? 4500
  return new Promise<readonly CodexCatalogModelEntry[]>((resolve) => {
    let settled = false
    let requestedModels = false

    const child = spawn(resolved, ['app-server', '--listen', 'stdio://'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })

    const finish = (entries: readonly CodexCatalogModelEntry[]): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      resolve(entries)
    }

    const timer = setTimeout(() => finish([]), timeoutMs)
    timer.unref()

    const writeFrame = (frame: unknown): void => {
      if (!child.stdin || child.stdin.destroyed) return
      try {
        child.stdin.write(`${JSON.stringify(frame)}\n`)
      } catch {
        // ignore
      }
    }

    const lineParser = createLineParser((parsed) => {
      if (settled) return
      const msg = asRecord(parsed)
      if (!msg) return
      if (msg.id === 1 && !requestedModels) {
        if (asRecord(msg.error)) {
          finish([])
          return
        }
        requestedModels = true
        writeFrame({ jsonrpc: '2.0', method: 'initialized', params: {} })
        writeFrame({
          jsonrpc: '2.0',
          id: 2,
          method: 'model/list',
          params: { includeHidden: false }
        })
        return
      }
      if (msg.id === 2) {
        if (asRecord(msg.error)) {
          finish([])
          return
        }
        finish(parseAppServerModelListResult(msg.result))
      }
    })

    child.stdout?.on('data', (chunk: Buffer) => lineParser.push(chunk))
    child.on('error', () => finish([]))
    child.on('close', () => {
      lineParser.flush()
      finish([])
    })

    writeFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'harbors-models', version: '0.1.0' } }
    })
  })
}

export function createCodexModelReader(options?: {
  readonly cliCompatibility?: AgentCliCompatibility
  readonly commandOverride?: string
}) {
  let cachedRemote: readonly CodexCatalogModelEntry[] = []
  let expiresAtMs = 0
  let pending: Promise<readonly CodexCatalogModelEntry[]> | undefined

  return async (discover = false): Promise<readonly CodexCatalogModelEntry[]> => {
    const now = Date.now()
    if (cachedRemote.length > 0 && now < expiresAtMs) {
      return cachedRemote
    }
    const localEntries = await readLocalCodexModelsCache(process.env.CODEX_HOME)
    if (!discover) {
      return cachedRemote.length > 0 ? cachedRemote : localEntries
    }
    if (pending) return pending

    pending = (async () => {
      const resolved = await resolveCodexBinary({
        commandOverride: options?.commandOverride,
        env: process.env
      })
      if (resolved && options?.cliCompatibility) {
        const ver = await probeCliVersion(resolved, { env: process.env })
        const profile = matchCliCompatibilityProfile(options.cliCompatibility, ver)
        if (profile?.id === 'legacy-exec') {
          return localEntries
        }
      }
      const remote = await queryCodexModelsViaAppServer({
        commandOverride: options?.commandOverride,
        env: process.env
      })
      if (remote.length > 0) {
        cachedRemote = remote
        expiresAtMs = Date.now() + 60_000
        return remote
      }
      return localEntries
    })().finally(() => {
      pending = undefined
    })

    return pending
  }
}
