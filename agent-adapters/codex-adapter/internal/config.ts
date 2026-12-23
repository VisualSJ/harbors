import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  enginePermissionChoices,
  normalizePermissionTier,
  type AgentConfigOption,
  type PermissionTier
} from '@harbor/contracts'
import { asRecord } from '../../event-normalizer/index.js'

const fallback = 'cli-default'
const CODEX_MODE_CHOICES = enginePermissionChoices('codex')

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

// Use only names and effort identifiers from the CLI's own catalog. Never send
// model instructions, account data or arbitrary config keys to clients.
export async function codexConfig(home: string | undefined, initial?: string) {
  const file = join(home || join(homedir(), '.codex'), 'models_cache.json')
  const models = new Map<string, string[]>()
  try {
    if ((await stat(file)).size > 16 * 1024 * 1024) return
    const data = asRecord(JSON.parse(await readFile(file, 'utf8')))
    if (!Array.isArray(data?.models)) return
    for (const item of data.models) {
      const entry = asRecord(item)
      const slug = entry?.slug
      if (entry?.visibility !== 'list' || typeof slug !== 'string' ||
          !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(slug) || slug === fallback) continue
      const levels = new Set<string>()
      if (Array.isArray(entry.supported_reasoning_levels)) {
        for (const level of entry.supported_reasoning_levels) {
          const effort = asRecord(level)?.effort
          if (typeof effort === 'string' && /^[a-z_]{1,32}$/.test(effort)) levels.add(effort)
        }
      }
      models.set(slug, [...levels])
      if (models.size >= 128) break
    }
  } catch { return }
  if (!models.size) return
  if (initial && !models.has(initial)) models.set(initial, [])
  let model = initial || fallback
  let effort = fallback
  function options(): AgentConfigOption[] {
    const levels = models.get(model) ?? []
    const select = (id: string, name: string, currentValue: string, values: string[]): AgentConfigOption => ({
      id, name, currentValue, category: id, type: 'select',
      options: [{ value: fallback, name: 'CLI default' }, ...values.map(value => ({ value, name: value }))]
    })
    const result = [select('model', 'Model', model, [...models.keys()])]
    if (levels.length) result.push(select('thought_level', 'Reasoning', effort, levels))
    return result
  }
  return {
    catalog: [...models].map(([name, levels]) => ({ name, levels })),
    options,
    update(id: string, value: string) {
      if (!options().find(opt => opt.id === id)?.options.some(choice => choice.value === value)) return false
      if (id === 'model') {
        model = value
        if (!models.get(model)?.includes(effort)) effort = fallback
      } else effort = value
      return true
    },
    args() {
      const args: string[] = []
      if (model !== fallback) args.push('--model', model)
      if (effort !== fallback) args.push('--effort', effort)
      return args
    }
  }
}
