import { useEffect, useState } from 'react'
import {
  isFilteredTuiCommand,
  normalizePermissionTier,
  sanitizeComposerCommands,
  type AgentComposerCommand,
  type AgentConfigOption,
  type WorkspaceMentionEntry
} from '@harbor/contracts'
import type { TranslatorFn } from '../../design-system/index.js'
import type { AgentTurnModel } from '../../state-agents/index.js'

export interface BotContextMentionTarget {
  readonly kind: 'project' | 'bot'
  readonly id: string
  readonly name: string
  readonly detail?: string
  readonly path?: string
}

export type ComposerAutocompleteItem =
  | {
      readonly itemKind: 'command'
      readonly key: string
      readonly command: AgentComposerCommand
      readonly primaryLabel: string
      readonly argumentHint?: string
      readonly description?: string
      readonly badgeKind: 'command' | 'skill' | 'prompt'
    }
  | {
      readonly itemKind: 'file-mention'
      readonly key: string
      readonly entry: WorkspaceMentionEntry
      readonly primaryLabel: string
      readonly description?: string
      readonly badgeKind: 'file' | 'directory'
    }
  | {
      readonly itemKind: 'bot-mention'
      readonly key: string
      readonly target: BotContextMentionTarget
      readonly primaryLabel: string
      readonly description?: string
      readonly badgeKind: 'project' | 'bot'
    }

export interface DetectedComposerTrigger {
  readonly mode: 'command' | 'mention'
  readonly trigger: '/' | '$' | '@'
  readonly query: string
  readonly replaceStart: number
  readonly replaceEnd: number
}

export interface KeyLikeEvent {
  readonly key: string
  readonly shiftKey?: boolean
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  readonly keyCode?: number
  readonly isComposing?: boolean
  readonly nativeEvent?: {
    readonly isComposing?: boolean
    readonly keyCode?: number
  }
}

export const TOUCH_COMPOSER_MEDIA_QUERY = '(pointer: coarse), (max-width: 760px)'

export interface MatchMediaWindowLike {
  readonly matchMedia?: (query: string) =>
    | {
        readonly matches: boolean
        readonly addEventListener?: (type: 'change', listener: () => void) => void
        readonly removeEventListener?: (type: 'change', listener: () => void) => void
        readonly addListener?: (listener: () => void) => void
        readonly removeListener?: (listener: () => void) => void
      }
    | undefined
}

export function isTouchComposerEnvironment(win?: MatchMediaWindowLike | null): boolean {
  const target = win === undefined ? (typeof window !== 'undefined' ? window : null) : win
  if (!target || typeof target.matchMedia !== 'function') return false
  try {
    return Boolean(target.matchMedia(TOUCH_COMPOSER_MEDIA_QUERY)?.matches)
  } catch {
    return false
  }
}

export function useTouchComposerMode(): boolean {
  const [touchMode, setTouchMode] = useState<boolean>(() => isTouchComposerEnvironment())

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      setTouchMode(false)
      return
    }
    let mql: ReturnType<NonNullable<MatchMediaWindowLike['matchMedia']>>
    try {
      mql = window.matchMedia(TOUCH_COMPOSER_MEDIA_QUERY)
    } catch {
      setTouchMode(false)
      return
    }
    if (!mql) {
      setTouchMode(false)
      return
    }
    const sync = () => setTouchMode(Boolean(mql?.matches))
    sync()
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', sync)
      return () => mql?.removeEventListener?.('change', sync)
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(sync)
      return () => mql?.removeListener?.(sync)
    }
    return
  }, [])

  return touchMode
}

export function isImeComposing(event: KeyLikeEvent): boolean {
  return Boolean(
    event.isComposing ||
      event.nativeEvent?.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229
  )
}

export function detectComposerTrigger(
  draft: string,
  cursorIndex: number,
  options?: { readonly allowDollar?: boolean }
): DetectedComposerTrigger | null {
  const safeCursor = Math.max(0, Math.min(draft.length, cursorIndex))
  const before = draft.slice(0, safeCursor)
  if (!before) return null

  // Walk backward to the start of the current whitespace-delimited token
  let tokenStart = before.length - 1
  while (tokenStart >= 0 && !/\s/.test(before[tokenStart]!)) {
    tokenStart--
  }
  tokenStart += 1
  if (tokenStart >= before.length) return null

  const token = before.slice(tokenStart)
  const firstChar = token[0]
  const rest = token.slice(1)

  if (firstChar === '/' || (firstChar === '$' && options?.allowDollar)) {
    // Reject URL/path-like tokens or double slashes (`//comment`)
    if (rest.startsWith('/') || rest.includes('//')) return null
    return {
      mode: 'command',
      trigger: firstChar,
      query: rest,
      replaceStart: tokenStart,
      replaceEnd: safeCursor
    }
  }

  if (firstChar === '@') {
    if (rest.includes('@')) return null
    return {
      mode: 'mention',
      trigger: '@',
      query: rest,
      replaceStart: tokenStart,
      replaceEnd: safeCursor
    }
  }

  return null
}

function fuzzyScore(text: string, lowerQuery: string): number {
  if (!lowerQuery) return 100
  const lower = text.toLowerCase()
  if (lower === lowerQuery) return 2000
  if (lower.startsWith(lowerQuery)) return 1500 - Math.min(200, lower.length - lowerQuery.length)
  const sub = lower.indexOf(lowerQuery)
  if (sub !== -1) return 1000 - sub * 5
  let qi = 0
  let bonus = 0
  let prev = -2
  for (let i = 0; i < lower.length && qi < lowerQuery.length; i++) {
    if (lower[i] === lowerQuery[qi]) {
      if (i === prev + 1) bonus += 10
      if (i === 0 || lower[i - 1] === '-' || lower[i - 1] === '_' || lower[i - 1] === ':') bonus += 14
      prev = i
      qi++
    }
  }
  return qi === lowerQuery.length ? 400 + bonus - Math.min(120, lower.length) : -1
}

export function filterComposerCommands(
  commands: readonly AgentComposerCommand[],
  query: string,
  agentKind?: string | null,
  limit = 40
): readonly ComposerAutocompleteItem[] {
  const sanitized = sanitizeComposerCommands(commands)
  const lowerQuery = query.trim().toLowerCase()
  const scored: Array<{ readonly item: ComposerAutocompleteItem; readonly score: number }> = []

  for (const cmd of sanitized) {
    if (isFilteredTuiCommand(cmd.name)) continue
    const nameScore = fuzzyScore(cmd.name, lowerQuery)
    const descScore =
      lowerQuery && cmd.description && cmd.description.toLowerCase().includes(lowerQuery)
        ? 250
        : -1
    const best = Math.max(nameScore, descScore)
    if (best < 0) continue
    const builtinBonus =
      !lowerQuery && (cmd.name === 'btw' || cmd.name === 'side')
        ? cmd.name === 'btw'
          ? 60
          : 55
        : 0
    const displayTrigger =
      agentKind === 'codex' && cmd.kind === 'skill' ? '$' : cmd.trigger
    scored.push({
      score: best + builtinBonus,
      item: {
        itemKind: 'command',
        key: `cmd:${displayTrigger}:${cmd.name}`,
        command: cmd,
        primaryLabel: `${displayTrigger}${cmd.name}`,
        ...(cmd.argumentHint ? { argumentHint: cmd.argumentHint } : {}),
        ...(cmd.description ? { description: cmd.description } : {}),
        badgeKind: cmd.kind
      }
    })
  }

  scored.sort((a, b) =>
    b.score !== a.score
      ? b.score - a.score
      : a.item.primaryLabel.localeCompare(b.item.primaryLabel)
  )
  return scored.slice(0, limit).map((s) => s.item)
}

export function filterBotContextMentions(
  targets: readonly BotContextMentionTarget[],
  query: string,
  limit = 35
): readonly ComposerAutocompleteItem[] {
  const lowerQuery = query.trim().toLowerCase()
  const scored: Array<{ readonly item: ComposerAutocompleteItem; readonly score: number }> = []

  for (const target of targets) {
    const nameScore = fuzzyScore(target.name, lowerQuery)
    const detailScore =
      lowerQuery &&
      ((target.path && target.path.toLowerCase().includes(lowerQuery)) ||
        (target.detail && target.detail.toLowerCase().includes(lowerQuery)))
        ? 260
        : -1
    const best = Math.max(nameScore, detailScore)
    if (best < 0) continue
    scored.push({
      score: best + (target.kind === 'project' ? 5 : 0),
      item: {
        itemKind: 'bot-mention',
        key: `bot-mention:${target.kind}:${target.id}`,
        target,
        primaryLabel: `@${target.name}`,
        ...(target.detail || target.path ? { description: target.detail ?? target.path } : {}),
        badgeKind: target.kind
      }
    })
  }

  scored.sort((a, b) =>
    b.score !== a.score
      ? b.score - a.score
      : a.item.primaryLabel.localeCompare(b.item.primaryLabel)
  )
  return scored.slice(0, limit).map((s) => s.item)
}

export function toFileMentionItems(
  entries: readonly WorkspaceMentionEntry[]
): readonly ComposerAutocompleteItem[] {
  return entries.map((entry) => ({
    itemKind: 'file-mention',
    key: `file:${entry.kind}:${entry.path}`,
    entry,
    primaryLabel: `@${entry.path}`,
    badgeKind: entry.kind
  }))
}

export function applyAutocompleteSelection(
  draft: string,
  activeTrigger: DetectedComposerTrigger,
  selected: ComposerAutocompleteItem,
  agentKind?: string | null
): { readonly nextDraft: string; readonly nextCursor: number } {
  const prefix = draft.slice(0, activeTrigger.replaceStart)
  const suffixRaw = draft.slice(activeTrigger.replaceEnd)

  let insertion: string
  if (selected.itemKind === 'command') {
    const { command } = selected
    if (command.kind === 'prompt' && command.template) {
      insertion = command.template
    } else if (agentKind === 'codex' && (command.kind === 'skill' || command.trigger === '$')) {
      insertion = `$${command.name} `
    } else {
      insertion = `${command.trigger}${command.name} `
    }
  } else if (selected.itemKind === 'file-mention') {
    insertion = `@${selected.entry.path} `
  } else {
    const { target } = selected
    insertion =
      target.kind === 'project' && target.path
        ? `@${target.name} (${target.path}) `
        : `@${target.name} `
  }

  const trimLeadingSpace = insertion.endsWith(' ') && suffixRaw.startsWith(' ')
  const suffix = trimLeadingSpace ? suffixRaw.slice(1) : suffixRaw
  const nextDraft = `${prefix}${insertion}${suffix}`
  return {
    nextDraft,
    nextCursor: prefix.length + insertion.length
  }
}

export function cycleNextPermissionMode(
  configOptions: readonly AgentConfigOption[]
): { readonly configId: string; readonly nextValue: string } | null {
  const modeOpt = configOptions.find(
    (opt) => opt.id === 'mode' || opt.category?.trim().toLowerCase() === 'mode'
  )
  if (!modeOpt || modeOpt.options.length < 2) return null
  const safeOptions = modeOpt.options
  if (safeOptions.length === 0) return null
  if (safeOptions.length === 1) {
    const only = safeOptions[0]!
    return only.value === modeOpt.currentValue ? null : { configId: modeOpt.id, nextValue: only.value }
  }
  const currentIdx = safeOptions.findIndex((c) => c.value === modeOpt.currentValue)
  const nextIdx = currentIdx === -1 ? 0 : (currentIdx + 1) % safeOptions.length
  const nextChoice = safeOptions[nextIdx]
  if (!nextChoice || nextChoice.value === modeOpt.currentValue) return null
  return { configId: modeOpt.id, nextValue: nextChoice.value }
}

export function extractSentPromptHistory(turns: readonly AgentTurnModel[]): readonly string[] {
  const out: string[] = []
  for (const turn of turns) {
    const prompt = turn.userPrompt?.trim()
    if (!prompt) continue
    if (out.at(-1) !== prompt) {
      out.push(prompt)
    }
  }
  return out
}

export interface PromptHistoryNavState {
  readonly index: number | null
  readonly stashedDraft: string
}

export function stepPromptHistory(params: {
  readonly direction: 'up' | 'down'
  readonly history: readonly string[]
  readonly state: PromptHistoryNavState
  readonly draft: string
  readonly selectionStart: number
  readonly selectionEnd: number
}): {
  readonly handled: boolean
  readonly nextDraft: string
  readonly nextState: PromptHistoryNavState
} {
  const { direction, history, state, draft, selectionStart, selectionEnd } = params
  if (history.length === 0) {
    return { handled: false, nextDraft: draft, nextState: state }
  }

  const hasSelection = selectionStart !== selectionEnd
  if (hasSelection) {
    return { handled: false, nextDraft: draft, nextState: state }
  }

  const isSingleLine = !draft.includes('\n')
  const activelyBrowsing = state.index !== null

  if (direction === 'up') {
    const atTopBoundary =
      draft.length === 0 ||
      (isSingleLine && (selectionStart === 0 || activelyBrowsing)) ||
      (activelyBrowsing && !draft.slice(0, selectionStart).includes('\n'))
    if (!atTopBoundary) {
      return { handled: false, nextDraft: draft, nextState: state }
    }
    if (state.index === null) {
      const nextIndex = history.length - 1
      return {
        handled: true,
        nextDraft: history[nextIndex]!,
        nextState: { index: nextIndex, stashedDraft: draft }
      }
    }
    if (state.index > 0) {
      const nextIndex = state.index - 1
      return {
        handled: true,
        nextDraft: history[nextIndex]!,
        nextState: { ...state, index: nextIndex }
      }
    }
    return { handled: true, nextDraft: draft, nextState: state }
  }

  // direction === 'down'
  if (state.index === null) {
    return { handled: false, nextDraft: draft, nextState: state }
  }
  const atBottomBoundary =
    draft.length === 0 ||
    isSingleLine ||
    !draft.slice(selectionEnd).includes('\n')
  if (!atBottomBoundary) {
    return { handled: false, nextDraft: draft, nextState: state }
  }

  if (state.index + 1 < history.length) {
    const nextIndex = state.index + 1
    return {
      handled: true,
      nextDraft: history[nextIndex]!,
      nextState: { ...state, index: nextIndex }
    }
  }

  return {
    handled: true,
    nextDraft: state.stashedDraft,
    nextState: { index: null, stashedDraft: '' }
  }
}

export interface GhostSuggestionContext {
  readonly canSend: boolean
  readonly running: boolean
  readonly isExited: boolean
  readonly hostOffline?: boolean
  readonly draft: string
  readonly autocompleteOpen: boolean
  readonly isComposing: boolean
  readonly isPureBotChat: boolean
  readonly agentKind?: string | null
  readonly configOptions: readonly AgentConfigOption[]
  readonly turns: readonly AgentTurnModel[]
  readonly sessionStatus?: string
  readonly nativeSuggestedPrompt?: string
  readonly dismissedStateKey: string | null
}

export function computeGhostStateKey(ctx: {
  readonly turns: readonly AgentTurnModel[]
  readonly sessionStatus?: string
  readonly currentTier?: string
  readonly nativeSuggestedPrompt?: string
}): string {
  const lastTurn = ctx.turns.at(-1)
  return [
    lastTurn?.turnId ?? 'empty',
    lastTurn?.status ?? ctx.sessionStatus ?? 'idle',
    ctx.currentTier ?? 'default',
    ctx.nativeSuggestedPrompt ?? ''
  ].join(':')
}

export function deriveGhostSuggestion(
  ctx: GhostSuggestionContext,
  t: TranslatorFn
): { readonly text: string; readonly stateKey: string } | null {
  if (
    !ctx.canSend ||
    ctx.running ||
    ctx.isExited ||
    ctx.hostOffline ||
    ctx.draft.length > 0 ||
    ctx.autocompleteOpen ||
    ctx.isComposing
  ) {
    return null
  }

  const modeOpt = ctx.configOptions.find(
    (opt) => opt.id === 'mode' || opt.category?.trim().toLowerCase() === 'mode'
  )
  const currentTier = normalizePermissionTier(modeOpt?.currentValue, ctx.agentKind)
  const stateKey = computeGhostStateKey({
    turns: ctx.turns,
    sessionStatus: ctx.sessionStatus,
    currentTier,
    nativeSuggestedPrompt: ctx.nativeSuggestedPrompt
  })
  if (ctx.dismissedStateKey === stateKey) {
    return null
  }

  const nativeTrimmed = ctx.nativeSuggestedPrompt?.trim()
  if (nativeTrimmed) {
    return { text: nativeTrimmed, stateKey }
  }

  const lastTurn = ctx.turns.at(-1)
  if (!lastTurn) {
    return {
      text: t(ctx.isPureBotChat ? 'chat.ghostStarterBot' : 'chat.ghostStarterProject'),
      stateKey
    }
  }

  if (lastTurn.status === 'failed' || ctx.sessionStatus === 'error') {
    return { text: t('chat.ghostFixFailed'), stateKey }
  }

  const hasAssistantReply = lastTurn.messages.some(
    (m) => m.role === 'assistant' && m.text.trim().length > 0
  )
  if (lastTurn.status === 'completed' && currentTier === 'plan' && hasAssistantReply) {
    return { text: t('chat.ghostImplementPlan'), stateKey }
  }

  return null
}
