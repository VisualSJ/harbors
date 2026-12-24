import {
  sanitizeComposerCommands,
  type AgentComposerCommand,
  type AgentConfigChoice,
  type AgentConfigOption,
  type AgentEvent,
  type AgentStatus
} from '@harbor/contracts'

export function normalizeStatusTransition(
  current: AgentStatus,
  next: AgentStatus,
  reason?: string
): AgentEvent | null {
  if (current === 'exited') {
    return null
  }
  if (current === next && reason === undefined) {
    return null
  }
  return reason !== undefined
    ? { type: 'session.status', status: next, reason }
    : { type: 'session.status', status: next }
}

export interface BufferedEventEmitter<T> {
  emit(event: T): void
  subscribe(listener: (event: T) => void): () => void
}

export function createBufferedEventEmitter<T>(maxBuffered = 128): BufferedEventEmitter<T> {
  const listeners = new Set<(event: T) => void>()
  const pending: T[] = []
  let hasSubscribed = false

  return {
    emit(event: T): void {
      if (!hasSubscribed) {
        if (pending.length < maxBuffered) {
          pending.push(event)
        }
        return
      }
      for (const listener of listeners) {
        try {
          listener(event)
        } catch {
          // Isolate listener errors so sibling subscribers still receive events.
        }
      }
    },
    subscribe(listener: (event: T) => void): () => void {
      listeners.add(listener)
      if (!hasSubscribed) {
        hasSubscribed = true
        const queued = pending.splice(0, pending.length)
        for (const item of queued) {
          try {
            listener(item)
          } catch {
            // Isolate listener errors.
          }
        }
      }
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function summarizeOutput(value: unknown, maxLength = 240): string {
  if (value === undefined || value === null) {
    return ''
  }
  let text: string
  if (typeof value === 'string') {
    text = value
  } else if (Array.isArray(value)) {
    const parts = value
      .map((item) => {
        if (typeof item === 'string') return item
        const rec = asRecord(item)
        if (rec && typeof rec.text === 'string') return rec.text
        return ''
      })
      .filter((s) => s.length > 0)
    text = parts.length > 0 ? parts.join('\n') : JSON.stringify(value)
  } else {
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
  }
  const normalized = text.trim()
  if (normalized.length <= maxLength) {
    return normalized
  }
  return `${normalized.slice(0, maxLength - 3)}...`
}

function parseAcpSelectChoices(rawOptions: unknown): readonly AgentConfigChoice[] {
  if (!Array.isArray(rawOptions)) return []
  const choices: AgentConfigChoice[] = []
  for (const rawItem of rawOptions) {
    const rec = asRecord(rawItem)
    if (rec === null) continue
    // Support ACP option groups ({ group, name, options: [...] }) as well as flat choices
    if (Array.isArray(rec.options)) {
      choices.push(...parseAcpSelectChoices(rec.options))
      continue
    }
    const value = asString(rec.value) ?? asString(rec.id)
    const name = asString(rec.name) ?? value
    if (value === undefined || value.length === 0 || name === undefined) continue
    const description = asString(rec.description)
    choices.push({
      value,
      name,
      ...(description !== undefined && description.length > 0 ? { description } : {})
    })
  }
  return choices
}

export function normalizeAcpConfigOptions(source: unknown): readonly AgentConfigOption[] {
  const container = asRecord(source)
  const rawList = Array.isArray(source)
    ? source
    : Array.isArray(container?.configOptions)
      ? container.configOptions
      : Array.isArray(container?.config_options)
        ? container.config_options
        : null

  const normalized: AgentConfigOption[] = []
  if (rawList !== null) {
    for (const rawOpt of rawList) {
      const rec = asRecord(rawOpt)
      if (rec === null) continue
      const id = asString(rec.id)
      const name = asString(rec.name) ?? id
      const currentValue = asString(rec.currentValue) ?? asString(rec.current_value)
      const type = asString(rec.type) ?? 'select'
      if (
        type !== 'select' ||
        id === undefined ||
        id.length === 0 ||
        name === undefined ||
        currentValue === undefined
      ) {
        continue
      }
      const options = parseAcpSelectChoices(rec.options)
      if (options.length === 0) continue
      const category = asString(rec.category)
      const description = asString(rec.description)
      normalized.push({
        id,
        name,
        ...(category !== undefined && category.length > 0 ? { category } : {}),
        type: 'select',
        currentValue,
        options,
        ...(description !== undefined && description.length > 0 ? { description } : {})
      })
    }
    if (normalized.length > 0) {
      return normalized
    }
  }

  // Fallback synthesis from legacy ACP session/new { models, modes } fields
  if (container === null) return []

  const modelsRec = asRecord(container.models)
  if (modelsRec !== null) {
    const currentModelId =
      asString(modelsRec.currentModelId) ?? asString(modelsRec.current_model_id)
    const availableModels = Array.isArray(modelsRec.availableModels)
      ? modelsRec.availableModels
      : Array.isArray(modelsRec.available_models)
        ? modelsRec.available_models
        : []
    const modelChoices: AgentConfigChoice[] = []
    for (const rawModel of availableModels) {
      const m = asRecord(rawModel)
      if (m === null) continue
      const value = asString(m.modelId) ?? asString(m.model_id) ?? asString(m.id)
      const name = asString(m.name) ?? value
      if (value === undefined || value.length === 0 || name === undefined) continue
      const description = asString(m.description)
      modelChoices.push({
        value,
        name,
        ...(description !== undefined && description.length > 0 ? { description } : {})
      })
    }
    if (currentModelId !== undefined && modelChoices.length > 0) {
      normalized.push({
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: currentModelId,
        options: modelChoices
      })
    }
  }

  const modesRec = asRecord(container.modes)
  if (modesRec !== null) {
    const currentModeId =
      asString(modesRec.currentModeId) ?? asString(modesRec.current_mode_id)
    const availableModes = Array.isArray(modesRec.availableModes)
      ? modesRec.availableModes
      : Array.isArray(modesRec.available_modes)
        ? modesRec.available_modes
        : []
    const modeChoices = parseAcpSelectChoices(availableModes)
    if (currentModeId !== undefined && modeChoices.length > 0) {
      normalized.push({
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: currentModeId,
        options: modeChoices
      })
    }
  }

  return normalized
}

export function extractSuggestedPrompt(source: unknown): string | undefined {
  const rec = asRecord(source)
  if (!rec) return undefined
  const raw =
    asString(rec.suggestedPrompt) ??
    asString(rec.suggested_prompt) ??
    asString(rec.nextPromptSuggestion) ??
    asString(rec.next_prompt_suggestion)
  const trimmed = raw?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

export function normalizeAcpAvailableCommands(source: unknown): readonly AgentComposerCommand[] {
  const container = asRecord(source)
  const rawList = Array.isArray(source)
    ? source
    : Array.isArray(container?.availableCommands)
      ? container.availableCommands
      : Array.isArray(container?.available_commands)
        ? container.available_commands
        : Array.isArray(container?.commands)
          ? container.commands
          : null
  if (!rawList) return []
  const items: AgentComposerCommand[] = []
  for (const entry of rawList) {
    if (typeof entry === 'string') {
      items.push({ name: entry, trigger: '/', kind: 'command', source: 'protocol' })
      continue
    }
    const rec = asRecord(entry)
    if (!rec) continue
    const name = asString(rec.name) ?? asString(rec.command) ?? asString(rec.id)
    if (!name) continue
    const description = asString(rec.description) ?? asString(rec.summary)
    const inputRec = asRecord(rec.input)
    const argumentHint =
      asString(inputRec?.hint) ??
      asString(rec.input) ??
      asString(rec.argumentHint) ??
      asString(rec.argument_hint)
    items.push({
      name,
      trigger: '/',
      kind: asString(rec.kind) === 'skill' ? 'skill' : 'command',
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
      source: 'protocol'
    })
  }
  return sanitizeComposerCommands(items)
}
