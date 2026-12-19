import type { AgentComposerCommand } from './agent-events.js'

/**
 * Pure terminal / TUI control commands that have no meaning in a persistent
 * structured web/mobile chat or would unexpectedly terminate the subprocess.
 */
export const TUI_ONLY_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'exit',
  'quit',
  'q',
  'logout',
  'login',
  'keybindings',
  'statusline',
  'status-line',
  'resume',
  'config',
  'vim',
  'emacs',
  'terminal-setup',
  'theme',
  'ide'
])

export function normalizeComposerCommandName(raw: string): string {
  return raw.trim().replace(/^[/+$]+/, '').trim()
}

export function isFilteredTuiCommand(rawName: string): boolean {
  const clean = normalizeComposerCommandName(rawName).toLowerCase()
  if (!clean) return true
  return TUI_ONLY_COMMAND_NAMES.has(clean)
}

export function sanitizeComposerCommands(
  commands: readonly AgentComposerCommand[]
): readonly AgentComposerCommand[] {
  const byKey = new Map<string, AgentComposerCommand>()
  for (const item of commands) {
    const cleanName = normalizeComposerCommandName(item.name)
    if (!cleanName || /\s/.test(cleanName) || isFilteredTuiCommand(cleanName)) continue
    const trigger: '/' | '$' = item.trigger === '$' ? '$' : '/'
    const normalized: AgentComposerCommand = {
      name: cleanName,
      trigger,
      kind: item.kind,
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      ...(item.argumentHint?.trim() ? { argumentHint: item.argumentHint.trim() } : {}),
      ...(item.template !== undefined ? { template: item.template } : {}),
      ...(item.source ? { source: item.source } : {})
    }
    const key = `${trigger}:${cleanName.toLowerCase()}`
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, normalized)
      continue
    }
    // Prefer workspace/protocol metadata or entries carrying fuller descriptions/templates
    const preferIncoming =
      (normalized.source === 'workspace' && existing.source !== 'workspace') ||
      (normalized.template && !existing.template) ||
      (normalized.description && !existing.description)
    if (preferIncoming) {
      byKey.set(key, {
        ...existing,
        ...normalized,
        description: normalized.description ?? existing.description,
        argumentHint: normalized.argumentHint ?? existing.argumentHint,
        template: normalized.template ?? existing.template
      })
    } else if (!existing.description && normalized.description) {
      byKey.set(key, { ...existing, description: normalized.description })
    }
  }
  return [...byKey.values()]
}
