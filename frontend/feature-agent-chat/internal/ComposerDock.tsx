import { ComposerPerchAction } from '../../plugin-api/index.js'
import { QueueStrip, type QueueControl } from './QueueStrip.js'
import {
  normalizePermissionTier,
  sanitizeComposerCommands,
  type AgentComposerCommand,
  type AgentConfigChoice,
  type AgentConfigOption,
  type WorkspaceMentionEntry
} from '@harbor/contracts'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Badge,
  Banner,
  BotIcon,
  ChevronDownIcon,
  CloseIcon,
  DropdownMenu,
  BoxIcon,
  BrainIcon,
  PaperclipIcon,
  ActionSurface,
  QuoteIcon,
  ShieldIcon as LucideShieldIcon,
  SlidersIcon,
  StatusDot,
  ZapIcon,
  useT,
  type TranslatorFn
} from '../../design-system/index.js'
import { DraftChip } from './AttachmentView.js'
import { attachmentAccept, clipboardFiles, validateAttachment } from './attachments.js'
import {
  useAgentsStore,
  type AgentApprovalModel,
  type AgentTurnModel,
  type ChatAttachmentRef,
  type OptimisticSubmission,
  type SessionAttachmentCapabilities
} from '../../state-agents/index.js'
import { ApprovalDock } from './ApprovalDock.js'
import {
  buildBuiltinSideChatCommands,
  formatQuoteChipPreview,
  parseSideChatCommand,
  type ChatQuoteItem
} from './quote-helpers.js'
import { ArrowUpIcon, StopSquareIcon } from './chat-helpers.js'
import {
  applyAutocompleteSelection,
  cycleNextPermissionMode,
  deriveGhostSuggestion,
  detectComposerTrigger,
  extractSentPromptHistory,
  filterBotContextMentions,
  filterComposerCommands,
  isModeOption,
  isImeComposing,
  stepPromptHistory,
  toFileMentionItems,
  useTouchComposerMode,
  type BotContextMentionTarget,
  type ComposerAutocompleteItem,
  type PromptHistoryNavState
} from './composer-ux.js'

function resolveConfigCategory(
  option: AgentConfigOption
): 'agent' | 'model' | 'thought_level' | 'mode' | 'other' {
  const key = (option.category ?? option.id).toLowerCase()
  if (key === 'agent' || option.id === 'agent') return 'agent'
  if (key === 'model') return 'model'
  if (key === 'thought_level' || key === 'thinking' || key === 'reasoning_effort') {
    return 'thought_level'
  }
  if (isModeOption(option)) return 'mode'
  return 'other'
}

function localizeConfigCategoryLabel(option: AgentConfigOption, t: TranslatorFn): string {
  const cat = resolveConfigCategory(option)
  if (cat === 'agent') return t('chat.configCategoryAgent')
  if (cat === 'model') return t('chat.configCategoryModel')
  if (cat === 'thought_level') return t('chat.configCategoryThought')
  if (cat === 'mode') return t('chat.configCategoryMode')
  return option.id === 'speed' ? t('chat.configCategorySpeed') : option.name
}

export function localizeConfigChoiceLabel(
  option: AgentConfigOption,
  choice: AgentConfigChoice,
  t: TranslatorFn
): string {
  const cat = resolveConfigCategory(option)
  if (choice.value === 'cli-default') return t('chat.cliDefault')
  const val = choice.value.toLowerCase()
  if (option.id === 'speed' && val === 'standard') return t('chat.speedStandard')
  if (option.id === 'speed' && val === 'fast') return t('chat.speedFast')
  if (cat === 'thought_level') {
    if (val === 'low') return t('chat.configThoughtLow')
    if (val === 'medium') return t('chat.configThoughtMedium')
    if (val === 'high') return t('chat.configThoughtHigh')
    if (val === 'xhigh') return t('chat.configThoughtXhigh')
  }
  if (cat === 'mode') return choice.name || choice.value
  return choice.name
}

function localizeConfigChoiceDesc(
  option: AgentConfigOption,
  choice: AgentConfigChoice | undefined,
  _t: TranslatorFn
): string | undefined {
  return choice?.description ?? option.description
}

function ComposerConfigBar({
  options,
  iconsOnly = false,
  permissionReason,
  loadingModels = false,
  disabled,
  updating,
  onChange,
  onSelectOpenChange
}: {
  readonly iconsOnly?: boolean
  readonly permissionReason?: string
  readonly options: readonly AgentConfigOption[]
  readonly loadingModels?: boolean
  readonly disabled: boolean
  readonly updating: boolean
  readonly onChange: (configId: string, value: string) => void
  readonly onSelectOpenChange?: (configId: string, open: boolean) => void
}) {
  const t = useT()
  const [permissionOpen, setPermissionOpen] = useState(false)
  const showLoadingModelPill =
    loadingModels && !options.some((option) => resolveConfigCategory(option) === 'model')
  if (options.length === 0 && !showLoadingModelPill) return null

  const itemsNodes = options.map((option) => {
    const cat = resolveConfigCategory(option)
    const categoryLabel = localizeConfigCategoryLabel(option, t)
    const activeChoice = option.options.find((c) => c.value === option.currentValue)
    const activeLabel = activeChoice
      ? localizeConfigChoiceLabel(option, activeChoice, t)
      : undefined
    const activeDesc = localizeConfigChoiceDesc(option, activeChoice, t)
    const tooltip = [categoryLabel, activeLabel || option.currentValue, activeDesc].filter(Boolean).join(' · ')

    const isBypassSafety =
      cat === 'mode' && normalizePermissionTier(option.currentValue) === 'bypass'
    const accelerated = option.id === 'speed' && option.currentValue === 'fast'

    const tone = isBypassSafety ? 'warning' : accelerated ? 'accent' : 'neutral'

    const items = option.options.map((choice) => ({
      value: choice.value,
      label: localizeConfigChoiceLabel(option, choice, t),
      description: localizeConfigChoiceDesc(option, choice, t),
      ...(choice.disabled ? { disabled: true } : {})
    }))

    const leadingIcon =
      cat === 'agent' ? (
        <BotIcon size={14} strokeWidth={1.75} />
      ) : cat === 'model' ? (
        <BoxIcon size={14} strokeWidth={1.75} />
      ) : cat === 'thought_level' ? (
        <BrainIcon size={14} strokeWidth={1.75} />
      ) : option.id === 'speed' ? (
        <ZapIcon size={14} strokeWidth={1.75} />
      ) : cat === 'mode' ? (
        <LucideShieldIcon size={14} strokeWidth={1.75} />
      ) : (
        <SlidersIcon size={14} strokeWidth={1.75} />
      )

    if (cat === 'mode' && permissionReason) {
      const label = activeLabel || option.currentValue
      return <ActionSurface key={option.id} side="top" align="end" open={permissionOpen}
        onOpenChange={open => {
          setPermissionOpen(open)
          onSelectOpenChange?.(option.id, open)
        }}
        trigger={<v-button type="button" className="hb-chat__permission-info" title={iconsOnly ? tooltip + ' · ' + permissionReason : permissionReason}
          data-warning={isBypassSafety || undefined} aria-label={categoryLabel + ' · ' + label + ' · ' + permissionReason}>
          {leadingIcon}<span>{label}</span>
        </v-button>}>
        <div className="hb-chat__permission-detail">{permissionReason}</div>
      </ActionSurface>
    }
    return (
      <v-select className={`hb-select hb-select--pill ${
          cat === 'model' ? 'hb-chat__config-select--model' : 'hb-chat__config-select--compact'
        }`} placement="top-start"
        key={option.id}
        data-tone={tone}
        aria-label={categoryLabel}
        placeholder={activeLabel}
        title={tooltip}
        value={option.currentValue}
        options={items}
        disabled={disabled || updating}
        onchange={event => {
          // Keep the confirmed configuration visible until the owner accepts the command.
          const host = event.currentTarget as HTMLElementTagNameMap['v-select']
          host.value = option.currentValue
          onChange(option.id, event.detail.value)
        }}
        onopen-changed={({ detail: { open } }) => onSelectOpenChange?.(option.id, open)}
      ><span slot="prefix" aria-hidden="true">{leadingIcon}</span></v-select>
    )
  })

  if (showLoadingModelPill) {
    const agentIndex = options.findIndex((option) => resolveConfigCategory(option) === 'agent')
    const insertIndex = agentIndex >= 0 ? agentIndex + 1 : 0
    itemsNodes.splice(
      insertIndex,
      0,
      <span
        key="__loading-models__"
        role="status"
        aria-live="polite"
        title={t('chat.loadingModels')}
        className="hb-chat__config-loading-pill"
      >
        <span
          className="hb-chat-workblock__spinner hb-chat__config-loading-spinner"
          aria-hidden="true"
        />
        <span className="hb-chat__loading-label">{t('chat.loadingModels')}</span>
      </span>
    )
  }

  return (
    <div
      className="hb-chat__config-bar"
      data-icons-only={iconsOnly || undefined}
      role="group"
      aria-label={t('chat.configToolbarAria')}
    >
      {itemsNodes}
    </div>
  )
}

export function shouldSubmitComposerKey(
  event: {
    readonly key: string
    readonly shiftKey: boolean
    readonly ctrlKey?: boolean
    readonly metaKey?: boolean
    readonly keyCode?: number
    readonly isComposing?: boolean
    readonly nativeEvent?: { readonly isComposing?: boolean; readonly keyCode?: number }
  },
  options?: { readonly touchMode?: boolean }
): boolean {
  if (event.key !== 'Enter' || isImeComposing(event)) return false
  if (options?.touchMode) {
    return !event.shiftKey && Boolean(event.metaKey || event.ctrlKey)
  }
  return !event.shiftKey
}

export interface ComposerDockProps {
  readonly queue?: QueueControl
  readonly hiddenQueueClientIds?: ReadonlySet<string>
  readonly optimisticQueueItems?: readonly OptimisticSubmission[]
  readonly onWithdrawQueuedText?: (text: string) => void
  readonly onRetryOptimistic?: (clientMessageId: string) => void
  readonly onWithdrawOptimistic?: (clientMessageId: string) => void
  readonly onDismissOptimistic?: (clientMessageId: string) => void
  readonly running?: boolean
  readonly enqueue?: boolean
  readonly sessionId?: string
  readonly workspaceId?: string
  readonly agentKind?: string | null
  readonly isPureBotChat?: boolean
  readonly hostOffline?: boolean
  readonly sessionStatus?: string
  readonly turns?: readonly AgentTurnModel[]
  readonly availableCommands?: readonly AgentComposerCommand[]
  readonly fileMentions?: readonly WorkspaceMentionEntry[]
  readonly botMentionTargets?: readonly BotContextMentionTarget[]
  readonly nativeSuggestedPrompt?: string
  readonly onSearchWorkspaceMentions?: (query: string) => Promise<readonly WorkspaceMentionEntry[]>
  readonly attachmentCapabilities?: SessionAttachmentCapabilities
  readonly visible: boolean
  readonly focused: boolean
  readonly draft: string
  readonly modeKey?: string
  readonly placeholder: string
  readonly hint?: string
  readonly busy: boolean
  readonly canSend: boolean
  readonly canInterrupt: boolean
  readonly permissionReason?: string
  readonly canConfigure: boolean
  readonly canApprove: boolean
  readonly isExited: boolean
  readonly updatingConfig: boolean
  readonly configOptions: readonly AgentConfigOption[]
  readonly loadingModels?: boolean
  readonly modelsFailed?: boolean
  readonly onReloadModels?: () => void
  readonly agentModeLabel: string
  readonly workspaceName?: string
  readonly pendingApprovals: readonly AgentApprovalModel[]
  readonly historySyncError?: {
    readonly message: string
    readonly retrying?: boolean
    readonly onRetry: () => void
  } | null
  readonly sessionError: string | null
  readonly outcomeUnknown: boolean
  readonly statusErrorReason: string | null
  readonly onDraftChange: (value: string) => void
  readonly onSubmit: (
    rawText: string,
    attachments?: readonly ChatAttachmentRef[],
    insert?: boolean
  ) => void
  readonly onStop: () => void
  readonly onApprove: (requestId: string, decision: 'allow' | 'deny') => void
  readonly onResetConfig?: () => Promise<void>
  readonly onConfigChange: (configId: string, value: string) => void
  readonly onDismissError: () => void
  readonly newBotChat?: boolean
  readonly autoFocus?: boolean
  readonly inlineConfig?: boolean
  readonly onLaunchAgent?: () => void
  readonly quotes?: readonly ChatQuoteItem[]
  readonly onRemoveQuote?: (quoteId: string) => void
  readonly focusSignal?: number
  readonly sideChatEnabled?: boolean
  readonly minimalSideChat?: boolean
  readonly onSideChatCommand?: (command: 'btw' | 'side', question: string) => void
  readonly composerPerch?: ReactNode
  readonly activeChildTaskCount?: number
  readonly onStopChildTasks?: () => void
}

export function ComposerDock({
  sessionId,
  workspaceId,
  agentKind,
  isPureBotChat = false,
  hostOffline = false,
  sessionStatus,
  turns = [],
  availableCommands,
  fileMentions,
  botMentionTargets = [],
  nativeSuggestedPrompt,
  onSearchWorkspaceMentions,
  attachmentCapabilities,
  visible,
  focused,
  draft,
  queue,
  hiddenQueueClientIds,
  optimisticQueueItems,
  onWithdrawQueuedText,
  onRetryOptimistic,
  onWithdrawOptimistic,
  onDismissOptimistic,
  running,
  enqueue,
  modeKey,
  placeholder,
  hint,
  busy,
  canSend,
  canInterrupt,
  canConfigure,
  permissionReason,
  canApprove,
  isExited,
  updatingConfig,
  configOptions,
  loadingModels = false,
  modelsFailed = false,
  onReloadModels,
  agentModeLabel,
  workspaceName,
  pendingApprovals,
  historySyncError = null,
  sessionError,
  outcomeUnknown,
  statusErrorReason,
  onDraftChange,
  onSubmit,
  onStop,
  onApprove,
  onResetConfig, onConfigChange,
  onDismissError,
  newBotChat,
  autoFocus,
  inlineConfig,
  onLaunchAgent,
  quotes = [],
  onRemoveQuote,
  focusSignal,
  sideChatEnabled = false,
  minimalSideChat = false,
  onSideChatCommand,
  composerPerch,
  activeChildTaskCount = 0,
  onStopChildTasks
}: ComposerDockProps) {
  const t = useT()
  const touchComposerMode = useTouchComposerMode()
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const handleConfigChange = (configId: string, value: string) => onConfigChange(configId, value)
  const [composerFocused, setComposerFocused] = useState(false)
  const [openSelectIds, setOpenSelectIds] = useState<ReadonlySet<string>>(() => new Set())
  const cardRef = useRef<HTMLDivElement | null>(null)
  const prevOverlayOpenRef = useRef(false)
  const [cursorIndex, setCursorIndex] = useState<number>(draft.length)
  const [composing, setComposing] = useState(false)
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null)
  const [dismissedGhostKey, setDismissedGhostKey] = useState<string | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [historyNav, setHistoryNav] = useState<PromptHistoryNavState>({
    index: null,
    stashedDraft: ''
  })
  const [discoveredCommands, setDiscoveredCommands] = useState<readonly AgentComposerCommand[]>([])
  const [remoteMentions, setRemoteMentions] = useState<readonly WorkspaceMentionEntry[]>([])

  useEffect(() => {
    setCursorIndex(draft.length)
  }, [draft.length])

  useEffect(() => {
    if (!focusSignal || !visible) return
    queueMicrotask(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      try {
        el.setSelectionRange(end, end)
      } catch {
        // Ignore in stub environments
      }
    })
  }, [focusSignal, visible])

  // Discover host/workspace slash commands & skills immediately (including blank lazy sessions)
  useEffect(() => {
    if (!visible || hostOffline || isExited) return
    const fetchCmds = useAgentsStore.getState().fetchComposerCommands
    if (!sessionId && !workspaceId && !agentKind) return
    let active = true
    void fetchCmds({
      ...(sessionId ? { sessionId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(agentKind ? { agentKind } : {})
    }).then((cmds) => {
      if (active) setDiscoveredCommands(cmds)
    })
    return () => {
      active = false
    }
  }, [visible, hostOffline, isExited, sessionId, workspaceId, agentKind])

  const builtinSideCommands = useMemo(
    () => (sideChatEnabled ? buildBuiltinSideChatCommands(t) : []),
    [sideChatEnabled, t]
  )

  const mergedCommands = useMemo(
    () => sanitizeComposerCommands([...builtinSideCommands, ...(availableCommands ?? []), ...discoveredCommands]),
    [builtinSideCommands, availableCommands, discoveredCommands]
  )

  const detectedTrigger = useMemo(() => {
    if (!visible || isExited || hostOffline || composing) return null
    return detectComposerTrigger(draft, cursorIndex, { allowDollar: agentKind === 'codex' })
  }, [visible, isExited, hostOffline, composing, draft, cursorIndex, agentKind])

  const triggerInstanceKey = detectedTrigger
    ? `${detectedTrigger.mode}:${detectedTrigger.trigger}:${detectedTrigger.replaceStart}:${detectedTrigger.query}`
    : null

  // Fetch workspace @ file/folder mentions when typing @ in a project or Worker session
  useEffect(() => {
    if (
      !detectedTrigger ||
      detectedTrigger.mode !== 'mention' ||
      isPureBotChat ||
      fileMentions !== undefined ||
      hostOffline
    ) {
      return
    }
    const searchFn =
      onSearchWorkspaceMentions ??
      ((q: string) =>
        useAgentsStore.getState().searchWorkspaceMentions({
          ...(sessionId ? { sessionId } : {}),
          ...(workspaceId ? { workspaceId } : {}),
          query: q,
          limit: 35
        }))
    let active = true
    void searchFn(detectedTrigger.query).then((entries) => {
      if (active) setRemoteMentions(entries)
    })
    return () => {
      active = false
    }
  }, [
    detectedTrigger,
    isPureBotChat,
    fileMentions,
    hostOffline,
    onSearchWorkspaceMentions,
    sessionId,
    workspaceId
  ])

  const autocompleteItems = useMemo<readonly ComposerAutocompleteItem[]>(() => {
    if (!detectedTrigger) return []
    if (detectedTrigger.mode === 'command') {
      return filterComposerCommands(mergedCommands, detectedTrigger.query, agentKind)
    }
    if (isPureBotChat) {
      return filterBotContextMentions(botMentionTargets, detectedTrigger.query)
    }
    const entries = fileMentions ?? remoteMentions
    return toFileMentionItems(entries)
  }, [
    detectedTrigger,
    mergedCommands,
    agentKind,
    isPureBotChat,
    botMentionTargets,
    fileMentions,
    remoteMentions
  ])

  const isMenuOpen =
    Boolean(detectedTrigger) &&
    triggerInstanceKey !== dismissedTriggerKey &&
    autocompleteItems.length > 0

  useEffect(() => {
    setActiveIndex(0)
  }, [triggerInstanceKey])

  const safeActiveIndex =
    autocompleteItems.length > 0
      ? Math.max(0, Math.min(activeIndex, autocompleteItems.length - 1))
      : 0

  const ghostSuggestion = useMemo(
    () =>
      minimalSideChat
        ? null
        : deriveGhostSuggestion(
        {
          canSend,
          running: Boolean(running),
          isExited,
          hostOffline,
          draft,
          autocompleteOpen: isMenuOpen,
          isComposing: composing,
          isPureBotChat,
          agentKind,
          configOptions,
          turns,
          sessionStatus,
          nativeSuggestedPrompt,
          dismissedStateKey: dismissedGhostKey
        },
        t
      ),
    [
      minimalSideChat,
      canSend,
      running,
      isExited,
      hostOffline,
      draft,
      isMenuOpen,
      composing,
      isPureBotChat,
      agentKind,
      configOptions,
      turns,
      sessionStatus,
      nativeSuggestedPrompt,
      dismissedGhostKey,
      t
    ]
  )

  const promptHistory = useMemo(() => extractSentPromptHistory(turns), [turns])

  const focusAndPlaceCaret = (pos: number) => {
    queueMicrotask(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      try {
        el.setSelectionRange(pos, pos)
      } catch {
        // Ignore non-DOM SSR/stub test environments
      }
      setCursorIndex(pos)
    })
  }

  const applySelection = (item: ComposerAutocompleteItem) => {
    if (!detectedTrigger) return
    const { nextDraft, nextCursor } = applyAutocompleteSelection(
      draft,
      detectedTrigger,
      item,
      agentKind
    )
    setDismissedTriggerKey(null)
    setHistoryNav({ index: null, stashedDraft: '' })
    onDraftChange(nextDraft)
    focusAndPlaceCaret(nextCursor)
  }

  const acceptGhostText = () => {
    if (!ghostSuggestion) return
    const text = ghostSuggestion.text
    setHistoryNav({ index: null, stashedDraft: '' })
    onDraftChange(text)
    focusAndPlaceCaret(text.length)
  }

  const picker = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [rejection, setRejection] = useState('')
  const supported = useAgentsStore(s => s.chatAttachmentsSupported)
  const drafts = useAgentsStore(s => sessionId ? s.draftsBySession[sessionId] : undefined) ?? []
  const caps = supported && sessionId && (attachmentCapabilities?.images || attachmentCapabilities?.files)
    ? attachmentCapabilities : undefined
  const canQueue = Boolean(enqueue && !hostOffline && !isExited)
  const canInsert = canQueue && Boolean(running) && Boolean(queue?.queue) && canInterrupt && !queue?.queue?.paused && !pendingApprovals.length
  const canAttach = !!caps && visible && !isExited && (canSend || canInterrupt || canQueue)
  const incompatible = drafts.find(d => !(d.image ? caps?.images : caps?.files))
  const warning = incompatible ? t(incompatible.image ? 'chat.noImages' : 'chat.noFiles') : rejection
  const sideCommandMatch = useMemo(
    () => (sideChatEnabled && onSideChatCommand ? parseSideChatCommand(draft) : null),
    [sideChatEnabled, onSideChatCommand, draft]
  )
  const canSubmitSideCommand = Boolean(sideCommandMatch && visible && !hostOffline && !isExited)
  const canSubmit =
    canSubmitSideCommand ||
    (visible &&
      (enqueue ? canQueue : canSend) &&
      !updatingConfig &&
      !isExited &&
      !warning &&
      (!!draft.trim() || drafts.length > 0 || quotes.length > 0) &&
      drafts.every((d) => d.status === 'ready'))
  const submit = (insert = false) => {
    if (canSubmitSideCommand && sideCommandMatch && onSideChatCommand) {
      setHistoryNav({ index: null, stashedDraft: '' })
      setDismissedTriggerKey(null)
      onSideChatCommand(sideCommandMatch.command, sideCommandMatch.question)
      return
    }
    if (!canSubmit || (insert && (queue?.busy || !canInsert))) return
    setHistoryNav({ index: null, stashedDraft: '' })
    setDismissedTriggerKey(null)
    onSubmit(
      draft,
      drafts.map((d) => ({ id: d.meta!.id })),
      insert
    )
  }

  const addFiles = (files: File[]) => {
    if (!canAttach || !caps || !sessionId) return
    let error = ''
    for (const file of files) {
      const state = useAgentsStore.getState()
      const check = validateAttachment(file, state.draftsBySession[sessionId] ?? [], caps, t)
      if (typeof check === 'string') error ||= file.name + ' · ' + check
      else void state.queueAttachment(sessionId, file, check.image)
    }
    setRejection(error)
  }

  const trimmedModeLabel = agentModeLabel.trim()
  const trimmedWorkspaceName = workspaceName?.trim() ?? ''
  const hasInteractiveConfig =
    configOptions.length > 0 || loadingModels || Boolean(onResetConfig)
  const hasConfigTrigger =
    hasInteractiveConfig || trimmedModeLabel.length > 0 || trimmedWorkspaceName.length > 0

  // Auto-resize composer textarea: exact 1-line height when empty, smooth growth up to CSS max-height
  useEffect(() => {
    const textarea = textareaRef.current
    if (!visible || !textarea) return
    const resize = () => {
      if (draft.length === 0) {
        textarea.style.height = ''
        textarea.style.overflowY = 'hidden'
        return
      }
      textarea.style.height = 'auto'
      const computed = window.getComputedStyle(textarea)
      const minHeight = Number.parseFloat(computed.minHeight) || 30
      const parsedMax = Number.parseFloat(computed.maxHeight)
      const maxHeight = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 180
      const nextHeight = Math.min(maxHeight, Math.max(textarea.scrollHeight, minHeight))
      textarea.style.height = `${nextHeight}px`
      textarea.style.overflowY = textarea.scrollHeight > maxHeight ? 'auto' : 'hidden'
    }
    resize()
    let width = textarea.clientWidth
    const observer = new ResizeObserver(() => {
      if (width === textarea.clientWidth) return
      width = textarea.clientWidth
      resize()
    })
    observer.observe(textarea)
    return () => observer.disconnect()
  }, [draft, visible, modeKey])

  const handleSelectOpenChange = (configId: string, open: boolean) => {
    setOpenSelectIds((prev) => {
      const has = prev.has(configId)
      if (open && has) return prev
      if (!open && !has) return prev
      const next = new Set(prev)
      if (open) next.add(configId)
      else next.delete(configId)
      return next
    })
  }

  // Keep open selects mounted when a split pane resizes. Measure again on close.
  const anyOverlayOpen = openSelectIds.size > 0 || configOpen
  const footerLeftRef = useRef<HTMLDivElement>(null)
  const [configLayout, setConfigLayout] = useState<'full' | 'icons' | 'menu'>('full')
  useEffect(() => {
    const footer = footerLeftRef.current
    const ruler = footer?.querySelector<HTMLElement>('.hb-chat__config-measure')
    if (!inlineConfig || !visible || !footer || !ruler || anyOverlayOpen) return
    const measure = () => {
      if (!footer.clientWidth) return
      const attach = footer.querySelector<HTMLElement>('.hb-chat__attach')
      const available = footer.clientWidth - (attach ? attach.offsetWidth + 6 : 0)
      const items = Array.from(ruler.children)
      const iconsWidth = items.reduce((width, item) =>
        width + (item.hasAttribute('data-model') ? item.getBoundingClientRect().width : 32), 0)
        + Math.max(0, items.length - 1) * 6
      setConfigLayout(available >= ruler.scrollWidth ? 'full' : available >= iconsWidth ? 'icons' : 'menu')
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(footer)
    observer.observe(ruler)
    return () => observer.disconnect()
  }, [inlineConfig, visible, minimalSideChat, anyOverlayOpen, configOptions, loadingModels, caps])

  const collapseConfig = inlineConfig && configLayout === 'menu'
  const inlineOptions = collapseConfig
    ? configOptions.filter(option => resolveConfigCategory(option) === 'model')
    : configOptions
  const menuOptions = collapseConfig
    ? configOptions.filter(option => resolveConfigCategory(option) !== 'model')
    : configOptions
  const showConfigMenu = inlineConfig ? collapseConfig && menuOptions.length > 0 : hasConfigTrigger
  const menuWarning = collapseConfig && menuOptions.some(option =>
    resolveConfigCategory(option) === 'mode' && normalizePermissionTier(option.currentValue) === 'bypass'
  )

  useEffect(() => {
    const wasOpen = prevOverlayOpenRef.current
    prevOverlayOpenRef.current = anyOverlayOpen
    if (!wasOpen || anyOverlayOpen) return
    queueMicrotask(() => {
      const active = document.activeElement
      if (active && cardRef.current?.contains(active)) return
      setComposerFocused(false)
    })
  }, [anyOverlayOpen])

  const isComposerExpanded =
    !minimalSideChat &&
    (composerFocused ||
      draft.length > 0 ||
      quotes.length > 0 ||
      drafts.length > 0 ||
      composing ||
      openSelectIds.size > 0 ||
      configOpen ||
      isMenuOpen)

  const compactModeOption = configOptions.find((o) => resolveConfigCategory(o) === 'mode')
  const compactModeLabel = compactModeOption
    ? (() => {
        const activeChoice = compactModeOption.options.find(
          (c) => c.value === compactModeOption.currentValue
        )
        return activeChoice
          ? localizeConfigChoiceLabel(compactModeOption, activeChoice, t)
          : compactModeOption.currentValue
      })()
    : null

  const handleEscapeLayer = (): boolean => {
    if (isMenuOpen && triggerInstanceKey) {
      setDismissedTriggerKey(triggerInstanceKey)
      return true
    }
    if (ghostSuggestion) {
      setDismissedGhostKey(ghostSuggestion.stateKey)
      return true
    }
    if (running && canInterrupt && !busy && !queue?.busy) {
      onStop()
      return true
    }
    if (
      !minimalSideChat &&
      composerFocused &&
      draft.length === 0 &&
      quotes.length === 0 &&
      drafts.length === 0 &&
      openSelectIds.size === 0 &&
      !configOpen
    ) {
      setComposerFocused(false)
      textareaRef.current?.blur()
      return true
    }
    return false
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!visible || !focused) return
    if (isImeComposing(event)) return

    if (event.key === 'Escape') {
      if (handleEscapeLayer()) {
        event.preventDefault()
        event.stopPropagation()
      }
      return
    }

    if (
      event.key === 'Tab' &&
      event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      if (canConfigure && !updatingConfig && !permissionReason) {
        const cycled = cycleNextPermissionMode(configOptions)
        if (cycled) {
          event.preventDefault()
          onConfigChange(cycled.configId, cycled.nextValue)
        }
      }
      return
    }

    if (isMenuOpen && autocompleteItems.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveIndex((idx) => (idx + 1) % autocompleteItems.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveIndex((idx) => (idx - 1 + autocompleteItems.length) % autocompleteItems.length)
        return
      }
      if (
        (event.key === 'Tab' && !event.shiftKey) ||
        (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey)
      ) {
        const chosen = autocompleteItems[safeActiveIndex]
        if (
          event.key === 'Enter' &&
          canSubmitSideCommand &&
          sideCommandMatch &&
          chosen?.itemKind === 'command' &&
          chosen.command.name === sideCommandMatch.command
        ) {
          event.preventDefault()
          submit()
          return
        }
        if (chosen) {
          event.preventDefault()
          applySelection(chosen)
          return
        }
      }
    }

    if (
      ghostSuggestion &&
      draft.length === 0 &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      (event.key === 'Tab' || event.key === 'ArrowRight')
    ) {
      event.preventDefault()
      acceptGhostText()
      return
    }

    if (
      !isMenuOpen &&
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      const selStart = event.currentTarget.selectionStart ?? draft.length
      const selEnd = event.currentTarget.selectionEnd ?? draft.length
      const stepped = stepPromptHistory({
        direction: event.key === 'ArrowUp' ? 'up' : 'down',
        history: promptHistory,
        state: historyNav,
        draft,
        selectionStart: selStart,
        selectionEnd: selEnd
      })
      if (stepped.handled) {
        event.preventDefault()
        setHistoryNav(stepped.nextState)
        onDraftChange(stepped.nextDraft)
        focusAndPlaceCaret(stepped.nextDraft.length)
        return
      }
    }

    if (shouldSubmitComposerKey(event, { touchMode: touchComposerMode })) {
      event.preventDefault()
      if (event.repeat) return
      submit(!touchComposerMode && !!running && (event.metaKey || event.ctrlKey))
    }
  }

  const disabled = isExited || hostOffline || (!canSend && !canQueue)
  useEffect(() => {
    if (!autoFocus || !visible || !focused || disabled) return
    textareaRef.current?.focus()
  }, [autoFocus, visible, focused, disabled, sessionId])
  const badgeLabel = (kind: ComposerAutocompleteItem['badgeKind']): string => {
    switch (kind) {
      case 'command':
        return t('chat.autocompleteKindCommand')
      case 'skill':
        return t('chat.autocompleteKindSkill')
      case 'prompt':
        return t('chat.autocompleteKindPrompt')
      case 'file':
        return t('chat.autocompleteKindFile')
      case 'directory':
        return t('chat.autocompleteKindDir')
      case 'project':
        return t('chat.autocompleteKindProject')
      case 'bot':
        return t('chat.autocompleteKindBot')
    }
  }

  const stopChildren = !minimalSideChat && !hostOffline && !isExited && activeChildTaskCount > 0 && onStopChildTasks ? (
    <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy || Boolean(queue?.busy)} onClick={onStopChildTasks}>
      {t('chat.stopActiveSubtasks', { count: activeChildTaskCount })}
    </v-button>
  ) : null

  const hasContent = Boolean(draft.trim() || drafts.length || quotes.length)
  const offerStop = canInterrupt && (running || !canSend)
  const showSend = (canSend && !enqueue) || (canQueue && hasContent)
  const splitSend = showSend && offerStop && canQueue
  const stopDisabled = busy || Boolean(queue?.busy)
  const primaryAction = showSend ? (
    <div className="hb-chat__send-action" data-split={splitSend || undefined}>
      <v-button type="button" title={t(enqueue ? 'chat.enqueue' : 'chat.send')}
        aria-label={t(enqueue ? 'chat.enqueue' : 'chat.send')}
        className="hb-chat__primary-btn hb-chat__primary-btn--send"
        disabled={!canSubmit} onClick={() => submit()}>
        <ArrowUpIcon />
      </v-button>
      {splitSend && (
        <DropdownMenu side="top" trigger={
          <v-button type="button" className="hb-chat__send-options"
            title={t('chat.sendOptions')} aria-label={t('chat.sendOptions')}>
            <ChevronDownIcon size={14} aria-hidden />
          </v-button>
        } items={[
          ...(canInsert && !canSubmitSideCommand ? [{
            id: 'insert', label: t('chat.insert'), description: t('chat.insertHint'),
            disabled: !canSubmit || Boolean(queue?.busy), onSelect: () => submit(true)
          }] : []),
          { id: 'stop', label: t('chat.stop'), danger: true, disabled: stopDisabled, onSelect: onStop }
        ]} />
      )}
    </div>
  ) : offerStop ? (
    <v-button type="button" title={t('chat.stop')} aria-label={t('chat.stop')}
      className="hb-chat__primary-btn hb-chat__primary-btn--stop"
      disabled={stopDisabled} onClick={onStop}>
      <StopSquareIcon />
    </v-button>
  ) : null

  return (
    <div
      className="hb-chat__dock"
      onMouseDownCapture={event => {
        // Safari can blur the editor without focusing the pressed queue button.
        if (event.button === 0 && cardRef.current?.contains(document.activeElement) &&
          (event.target as Element).closest('.hb-turn-queue v-button')) event.preventDefault()
      }}
      onBlurCapture={event => {
        const next = event.relatedTarget as Node | null
        if (next && event.currentTarget.contains(next)) return
        if (!anyOverlayOpen) setComposerFocused(false)
      }}
      onKeyDown={(event) => {
        if (!visible || !focused || event.defaultPrevented || isImeComposing(event)) return
        if ((event.target as Element).closest('.hb-chat__send-action [role="menu"]')) return
        if (event.key === 'Escape' && handleEscapeLayer()) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}
    >
      <div className="hb-chat__dock-inner"
        onPaste={canAttach ? event => {
          const files = clipboardFiles(event.clipboardData)
          if (!files.length) return
          if (!event.clipboardData.types.includes('text/plain')) event.preventDefault()
          addFiles(files)
        } : undefined}
        onDragEnter={event => {
          if (canAttach && event.dataTransfer.types.includes('Files')) setDragging(true)
        }}
        onDragOver={event => {
          if (event.dataTransfer.types.includes('Files')) {
            event.preventDefault()
            event.dataTransfer.dropEffect = canAttach ? 'copy' : 'none'
          }
        }}
        onDragLeave={event => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false)
        }}
        onDrop={event => {
          setDragging(false)
          if (!event.dataTransfer.files.length) return
          event.preventDefault()
          addFiles(Array.from(event.dataTransfer.files))
        }}
      >
        <ApprovalDock
          approvals={pendingApprovals}
          busy={busy || !canApprove}
          onDecision={onApprove}
        />

        {modelsFailed ? (
          <Banner
            variant="danger"
            action={
              onReloadModels ? (
                <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={onReloadModels}>
                  {t('prefs.retry')}
                </v-button>
              ) : undefined
            }
          >
            {t('chat.modelsFailed')}
          </Banner>
        ) : null}

        {historySyncError ? (
          <Banner
            variant="warning"
            action={
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                size="sm"
                disabled={Boolean(historySyncError.retrying)}
                onClick={historySyncError.onRetry}
              >
                {t('workbench.retry')}
              </v-button>
            }
          >
            {t('history.failed')} {historySyncError.message}
          </Banner>
        ) : null}

        {sessionError ? (
          <Banner
            variant="danger"
            action={
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={onDismissError}>
                {t('common.dismiss')}
              </v-button>
            }
          >
            {outcomeUnknown ? t('chat.outcomeUnknown') : sessionError}
          </Banner>
        ) : null}

        {statusErrorReason && statusErrorReason !== sessionError ? (
          <Banner variant="danger">{statusErrorReason}</Banner>
        ) : null}

        {isExited ? (
          <Banner
            variant="warning"
            action={
              onLaunchAgent ? (
                <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" onClick={onLaunchAgent}>
                  {t(newBotChat ? 'bot.newChat' : 'chat.startNewAgent')}
                </v-button>
              ) : undefined
            }
          >
            {t('chat.sessionEndedBanner')}
          </Banner>
        ) : null}

        {!composerPerch && stopChildren ? (
          <div className="hb-chat__subtask-bar" role="status" aria-live="polite">
            <span className="hb-chat__subtask-bar-label">
              <StatusDot tone="running" pulse />
              <span>{t('chat.waitingSubtasks')}</span>
            </span>
            {stopChildren}
          </div>
        ) : null}

        {queue && (
          <QueueStrip
            control={queue}
            insert={canInsert}
            hiddenClientMessageIds={hiddenQueueClientIds}
            optimisticItems={optimisticQueueItems}
            onWithdrawServerItem={
              onWithdrawQueuedText ? (item) => onWithdrawQueuedText(item.content) : undefined
            }
            onRetryOptimistic={onRetryOptimistic}
            onWithdrawOptimistic={onWithdrawOptimistic}
            onDismissOptimistic={onDismissOptimistic}
          />
        )}
        <div
          className={`hb-chat__composer-wrap${
            !minimalSideChat && composerPerch ? ' hb-chat__composer-wrap--with-perch' : ''
          }`}
          data-autocomplete-open={isMenuOpen || undefined}
        >
          {!minimalSideChat && composerPerch ? (
            <ComposerPerchAction.Provider value={stopChildren}>{composerPerch}</ComposerPerchAction.Provider>
          ) : null}
          {isMenuOpen ? (
            <div
              className="hb-chat__autocomplete"
              role="listbox"
              aria-label={t('chat.autocompleteAria')}
            >
              {autocompleteItems.map((item, idx) => {
                const active = idx === safeActiveIndex
                return (
                  <v-button
                    key={item.key}
                    type="button"
                    role="option"
                    aria-selected={String(active)}
                    className={`hb-chat__autocomplete-item${
                      active ? ' hb-chat__autocomplete-item--active' : ''
                    }`}
                    onPointerEnter={e => {
                      if (e.pointerType === 'mouse') setActiveIndex(idx)
                    }}
                    onPointerDown={e => e.preventDefault()}
                    onClick={() => applySelection(item)}
                  >
                    <span className="hb-chat__autocomplete-main">
                      <span className="hb-chat__autocomplete-label">{item.primaryLabel}</span>
                      {'argumentHint' in item && item.argumentHint ? (
                        <span className="hb-chat__autocomplete-arg">{item.argumentHint}</span>
                      ) : null}
                      {item.description ? (
                        <span className="hb-chat__autocomplete-desc">{item.description}</span>
                      ) : null}
                    </span>
                    <Badge variant="neutral">{badgeLabel(item.badgeKind)}</Badge>
                  </v-button>
                )
              })}
            </div>
          ) : null}
        <div
          ref={cardRef}
          data-dragging={dragging || undefined}
          data-expanded={isComposerExpanded || undefined}
          className={`hb-chat__composer-card${
            isComposerExpanded ? ' hb-chat__composer-card--expanded' : ' hb-chat__composer-card--compact'
          }${
            minimalSideChat ? ' hb-chat__composer-card--minimal' : ''
          }${
            isExited ? ' hb-chat__composer-card--disabled' : ''
          }`}
          onFocusCapture={() => {
            if (!minimalSideChat) setComposerFocused(true)
          }}
          onClick={(event) => {
            if (minimalSideChat || isComposerExpanded) return
            const target = event.target as Element | null
            if (target?.closest('v-button, button, input, v-input, v-number, v-select, [role="listbox"], [role="menu"]')) return
            setComposerFocused(true)
            textareaRef.current?.focus()
          }}
        >
          {warning && (
            <div className="hb-chat__attachment-warning" role="alert">
              {warning}
              {!incompatible && <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => setRejection('')}>
                {t('common.dismiss')}
              </v-button>}
            </div>
          )}
          {quotes.length > 0 ? (
            <div className="hb-chat__quote-chips" role="list" aria-label={t('chat.quoteChipsAria')}>
              {quotes.map((quote) => (
                <div key={quote.id} className="hb-chat__quote-chip" role="listitem">
                  <QuoteIcon size={12} className="hb-chat__quote-chip-icon" aria-hidden />
                  {quote.lang ? <Badge variant="neutral">{quote.lang}</Badge> : null}
                  <span className="hb-chat__quote-chip-text" title={quote.text}>
                    {formatQuoteChipPreview(quote)}
                  </span>
                  {onRemoveQuote ? (
                    <v-button
                      type="button"
                      className="hb-chat__quote-chip-remove"
                      aria-label={t('chat.removeQuoteAria')}
                      onClick={() => onRemoveQuote(quote.id)}
                    >
                      <CloseIcon size={12} aria-hidden />
                    </v-button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
          {sessionId && drafts.length > 0 && (
            <div className="hb-chat__attachments" aria-live="polite">
              {drafts.map(item => (
                <DraftChip key={item.key} item={item}
                  onRemove={() => {
                    setRejection('')
                    useAgentsStore.getState().removeAttachment(sessionId, item.key)
                  }}
                  onRetry={canAttach && caps && (item.image ? caps.images : caps.files) ? () => {
                    void useAgentsStore.getState().queueAttachment(sessionId, item.file, item.image, item.key)
                  } : undefined}
                />
              ))}
            </div>
          )}
          <div className="hb-chat__input-row">
            {!minimalSideChat && !isComposerExpanded && caps && (
              <>
                <input hidden multiple type="file" ref={picker} accept={attachmentAccept(caps)}
                  onChange={event => {
                    addFiles(Array.from(event.target.files ?? []))
                    event.target.value = ''
                  }}
                />
                <v-button type="button" className="hb-chat__config-btn hb-chat__attach"
                  disabled={!canAttach} aria-label={t('chat.attach')} title={t('chat.attachHint')}
                  onClick={() => picker.current?.click()}>
                  <PaperclipIcon size={15} />
                </v-button>
              </>
            )}
            <div className="hb-chat__textarea-wrap">
              <textarea
                ref={textareaRef}
                rows={1}
                enterKeyHint={touchComposerMode ? 'enter' : 'send'}
                className="hb-chat__textarea"
                placeholder={ghostSuggestion ? '' : placeholder}
                aria-label={hint ?? placeholder}
                title={hint}
                value={draft}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={(e) => {
                  setComposing(false)
                  setCursorIndex(e.currentTarget.selectionStart ?? e.currentTarget.value.length)
                }}
                onSelect={(e) => {
                  setCursorIndex(e.currentTarget.selectionStart ?? e.currentTarget.value.length)
                }}
                onChange={(e) => {
                  setDismissedTriggerKey(null)
                  setHistoryNav({ index: null, stashedDraft: '' })
                  setCursorIndex(e.target.selectionStart ?? e.target.value.length)
                  onDraftChange(e.target.value)
                }}
                onKeyDown={handleKeyDown}
                disabled={isExited || hostOffline || (!canSend && !canQueue && !running && !canInterrupt)}
              />
              {ghostSuggestion ? (
                <div className="hb-chat__ghost-layer">
                  <span className="hb-chat__ghost-text" aria-hidden="true">
                    {ghostSuggestion.text}
                  </span>
                  <v-button
                    type="button"
                    tabIndex={-1}
                    className="hb-chat__ghost-accept"
                    aria-label={t('chat.ghostAcceptAria')}
                    title={t('chat.ghostAcceptAria')}
                    onPointerDown={(e) => e.preventDefault()}
                    onClick={acceptGhostText}
                  >
                    <kbd className="hb-chat__ghost-kbd">Tab</kbd>
                    <span className="hb-chat__ghost-tap">{t('chat.ghostTapAccept')}</span>
                  </v-button>
                </div>
              ) : null}
            </div>
            {minimalSideChat || !isComposerExpanded ? (
              <div className="hb-chat__composer-compact-actions">
                {!minimalSideChat && compactModeLabel ? (
                  <v-button
                    type="button"
                    className="hb-chat__compact-mode"
                    disabled={isExited}
                    title={permissionReason}
                    aria-label={permissionReason ? compactModeLabel + ' · ' + permissionReason : t('chat.configCategoryMode')}
                    onClick={() => {
                      setComposerFocused(true)
                      textareaRef.current?.focus()
                    }}
                  >
                    {compactModeLabel}
                  </v-button>
                ) : null}
                {primaryAction}
              </div>
            ) : null}
          </div>
          {!minimalSideChat && (
          <div className="hb-chat__composer-footer-collapse" aria-hidden={!isComposerExpanded}>
          <div className="hb-chat__composer-footer">
            <div ref={footerLeftRef} className="hb-chat__composer-footer-left">
              {isComposerExpanded && caps && (
                <>
                  <input hidden multiple type="file" ref={picker} accept={attachmentAccept(caps)}
                    onChange={event => {
                      addFiles(Array.from(event.target.files ?? []))
                      event.target.value = ''
                    }}
                  />
                  <v-button type="button" className="hb-chat__config-btn hb-chat__attach"
                    disabled={!canAttach} aria-label={t('chat.attach')} title={t('chat.attachHint')}
                    onClick={() => picker.current?.click()}>
                    <PaperclipIcon size={16} />
                  </v-button>
                </>
              )}
              {inlineConfig && (
                <div className="hb-chat__config-measure-clip" aria-hidden="true">
                  <div className="hb-chat__config-measure">
                    {configOptions.map(option => {
                      const choice = option.options.find(item => item.value === option.currentValue)
                      return (
                        <span key={option.id} data-model={resolveConfigCategory(option) === 'model' || undefined}>
                          {choice ? localizeConfigChoiceLabel(option, choice, t) : option.currentValue}
                        </span>
                      )
                    })}
                    {loadingModels && !configOptions.some(option => resolveConfigCategory(option) === 'model') &&
                      <span data-model>{t('chat.loadingModels')}</span>}
                  </div>
                </div>
              )}
              {inlineConfig && (configOptions.length > 0 || loadingModels) ? (
                <ComposerConfigBar
                  options={inlineOptions}
                  iconsOnly={configLayout === 'icons'}
                  permissionReason={permissionReason}
                  loadingModels={loadingModels}
                  disabled={!canConfigure}
                  updating={updatingConfig}
                  onChange={handleConfigChange}
                  onSelectOpenChange={handleSelectOpenChange}
                />
              ) : null}
              {showConfigMenu ? (
                <div className="hb-chat__config-trigger-wrap">
                  <ActionSurface
                    open={configOpen}
                    onOpenChange={setConfigOpen}
                    side="top"
                    align="start"
                    className="hb-chat__config-popover"
                    trigger={
                      <v-button
                        type="button"
                        className="hb-chat__config-btn"
                        aria-label={t('chat.configToolbarAria')}
                        data-warning={menuWarning || undefined}
                        aria-expanded={String(configOpen)}
                        title={t('chat.configToolbarAria')}
                        disabled={hasInteractiveConfig && updatingConfig}
                      >
                        <SlidersIcon size={14} aria-hidden />
                      </v-button>
                    }
                  >
                    <div className="hb-chat__config-sheet">
                      <div className="hb-chat__config-sheet-header">
                        <span className="hb-chat__config-title">{t('chat.configToolbarAria')}</span>
                        {trimmedWorkspaceName ? (
                          <span className="hb-chat__workspace-label" title={trimmedWorkspaceName}>
                            {trimmedWorkspaceName}
                          </span>
                        ) : null}
                      </div>
                      {menuOptions.length > 0 || loadingModels ? (
                        <ComposerConfigBar
                          options={menuOptions}
                          permissionReason={permissionReason}
                          loadingModels={!inlineConfig && loadingModels}
                          disabled={!canConfigure}
                          updating={updatingConfig}
                          onChange={handleConfigChange}
                          onSelectOpenChange={handleSelectOpenChange}
                        />
                      ) : trimmedModeLabel ? (
                        <span className="hb-chat__mode-pill">{trimmedModeLabel}</span>
                      ) : null}
                      {onResetConfig ? (
                        <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                          size="sm"
                          title={t('prefs.resetHint')}
                          disabled={!canConfigure || updatingConfig}
                          onClick={() => void onResetConfig()}
                        >
                          {t('prefs.restore')}
                        </v-button>
                      ) : null}
                    </div>
                  </ActionSurface>
                </div>
              ) : null}
            </div>

            {isComposerExpanded ? (
              <div className="hb-chat__composer-actions">
                {primaryAction}
              </div>
            ) : null}
          </div>
          </div>
          )}
        </div>
        </div>
      </div>
    </div>
  )
}
