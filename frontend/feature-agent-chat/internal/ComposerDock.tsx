import type { AgentConfigChoice, AgentConfigOption } from '@harbor/contracts'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  Banner,
  Button,
  CpuIcon,
  Popover,
  Select,
  ShieldIcon as LucideShieldIcon,
  SlidersIcon,
  ZapIcon,
  useT,
  type SelectOptionItem,
  type SelectTone,
  type TranslatorFn
} from '../../design-system/index.js'
import type { AgentApprovalModel } from '../../state-agents/index.js'
import { ApprovalDock } from './ApprovalDock.js'
import { ArrowUpIcon, StopSquareIcon } from './chat-helpers.js'

function resolveConfigCategory(
  option: AgentConfigOption
): 'model' | 'thought_level' | 'mode' | 'other' {
  const key = (option.category ?? option.id).toLowerCase()
  if (key === 'model') return 'model'
  if (key === 'thought_level' || key === 'thinking' || key === 'reasoning_effort') {
    return 'thought_level'
  }
  if (key === 'mode' || key === 'permission_mode' || key === 'approval_policy') return 'mode'
  return 'other'
}

function localizeConfigCategoryLabel(option: AgentConfigOption, t: TranslatorFn): string {
  const cat = resolveConfigCategory(option)
  if (cat === 'model') return t('chat.configCategoryModel')
  if (cat === 'thought_level') return t('chat.configCategoryThought')
  if (cat === 'mode') return t('chat.configCategoryMode')
  return option.name
}

function localizeConfigChoiceLabel(
  option: AgentConfigOption,
  choice: AgentConfigChoice,
  t: TranslatorFn
): string {
  const cat = resolveConfigCategory(option)
  if (choice.value === 'cli-default') return t('chat.cliDefault')
  const val = choice.value.toLowerCase()
  if (cat === 'thought_level') {
    if (val === 'low' || val === 'fast') return t('chat.configThoughtLow')
    if (val === 'medium' || val === 'balanced') return t('chat.configThoughtMedium')
    if (val === 'high' || val === 'deep') return t('chat.configThoughtHigh')
    if (val === 'xhigh' || val === 'extra') return t('chat.configThoughtXhigh')
  }
  if (cat === 'mode') {
    if (val === 'default') return t('chat.configModeDefault')
    if (val === 'accept-edits' || val === 'accept_edits') return t('chat.configModeAcceptEdits')
    if (val === 'auto') return t('chat.configModeAuto')
    if (val === 'plan') return t('chat.configModePlan')
  }
  return choice.name
}

function localizeConfigChoiceDesc(
  option: AgentConfigOption,
  choice: AgentConfigChoice | undefined,
  t: TranslatorFn
): string | undefined {
  if (!choice) return option.description
  const cat = resolveConfigCategory(option)
  const val = choice.value.toLowerCase()
  if (cat === 'mode') {
    if (val === 'default') return t('chat.configModeDefaultDesc')
    if (val === 'accept-edits' || val === 'accept_edits') {
      return t('chat.configModeAcceptEditsDesc')
    }
    if (val === 'auto') return t('chat.configModeAutoDesc')
    if (val === 'plan') return t('chat.configModePlanDesc')
  }
  return choice.description ?? option.description
}

function ComposerConfigBar({
  options,
  disabled,
  updating,
  onChange
}: {
  readonly options: readonly AgentConfigOption[]
  readonly disabled: boolean
  readonly updating: boolean
  readonly onChange: (configId: string, value: string) => void
}) {
  const t = useT()
  if (options.length === 0) return null

  return (
    <div
      className="hb-chat__config-bar"
      role="group"
      aria-label={t('chat.configToolbarAria')}
    >
      {options.map((option) => {
        const cat = resolveConfigCategory(option)
        const categoryLabel = localizeConfigCategoryLabel(option, t)
        const activeChoice = option.options.find((c) => c.value === option.currentValue)
        const activeDesc = localizeConfigChoiceDesc(option, activeChoice, t)
        const tooltip = activeDesc ? `${categoryLabel}: ${activeDesc}` : categoryLabel

        const isAutoSafety =
          cat === 'mode' &&
          (option.currentValue === 'auto' || option.currentValue === 'accept-edits')
        const isFastThought = cat === 'thought_level' && option.currentValue === 'low'

        const tone: SelectTone = isAutoSafety
          ? 'warning'
          : isFastThought
            ? 'accent'
            : 'neutral'

        const items: readonly SelectOptionItem[] = option.options.map((choice) => ({
          value: choice.value,
          label: localizeConfigChoiceLabel(option, choice, t),
          description: localizeConfigChoiceDesc(option, choice, t)
        }))

        const leadingIcon =
          cat === 'model' ? (
            <CpuIcon size={12} strokeWidth={1.75} />
          ) : cat === 'thought_level' ? (
            <ZapIcon size={12} strokeWidth={1.75} />
          ) : cat === 'mode' ? (
            <LucideShieldIcon size={12} strokeWidth={1.75} />
          ) : (
            <SlidersIcon size={12} strokeWidth={1.75} />
          )

        return (
          <Select
            key={option.id}
            variant="pill"
            tone={tone}
            side="top"
            align="start"
            ariaLabel={categoryLabel}
            title={tooltip}
            leadingIcon={leadingIcon}
            value={option.currentValue}
            options={items}
            disabled={disabled || updating}
            className={
              cat === 'model' ? 'hb-chat__config-select--model' : 'hb-chat__config-select--compact'
            }
            onValueChange={(nextValue) => onChange(option.id, nextValue)}
          />
        )
      })}
    </div>
  )
}

export function shouldSubmitComposerKey(event: {
  readonly key: string
  readonly shiftKey: boolean
  readonly nativeEvent?: { readonly isComposing?: boolean }
}): boolean {
  return event.key === 'Enter' && !event.shiftKey && !event.nativeEvent?.isComposing
}

export interface ComposerDockProps {
  readonly visible: boolean
  readonly focused: boolean
  readonly draft: string
  readonly modeKey?: string
  readonly placeholder: string
  readonly hint?: string
  readonly busy: boolean
  readonly canSend: boolean
  readonly canInterrupt: boolean
  readonly canConfigure: boolean
  readonly canApprove: boolean
  readonly isExited: boolean
  readonly updatingConfig: boolean
  readonly configOptions: readonly AgentConfigOption[]
  readonly agentModeLabel: string
  readonly workspaceName?: string
  readonly pendingApprovals: readonly AgentApprovalModel[]
  readonly sessionError: string | null
  readonly outcomeUnknown: boolean
  readonly statusErrorReason: string | null
  readonly onDraftChange: (value: string) => void
  readonly onSubmit: (rawText: string) => void
  readonly onStop: () => void
  readonly onApprove: (requestId: string, decision: 'allow' | 'deny') => void
  readonly onResetConfig?: () => Promise<void>
  readonly onConfigChange: (configId: string, value: string) => void
  readonly onDismissError: () => void
  readonly onLaunchAgent?: () => void
}

export function ComposerDock({
  visible,
  focused,
  draft,
  modeKey,
  placeholder,
  hint,
  busy,
  canSend,
  canInterrupt,
  canConfigure,
  canApprove,
  isExited,
  updatingConfig,
  configOptions,
  agentModeLabel,
  workspaceName,
  pendingApprovals,
  sessionError,
  outcomeUnknown,
  statusErrorReason,
  onDraftChange,
  onSubmit,
  onStop,
  onApprove,
  onResetConfig, onConfigChange,
  onDismissError,
  onLaunchAgent
}: ComposerDockProps) {
  const t = useT()
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [configOpen, setConfigOpen] = useState(false)

  const trimmedModeLabel = agentModeLabel.trim()
  const trimmedWorkspaceName = workspaceName?.trim() ?? ''
  const hasInteractiveConfig = configOptions.length > 0 || Boolean(onResetConfig)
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

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!visible || !focused) return
    if (shouldSubmitComposerKey(event)) {
      event.preventDefault()
      if (canSend) {
        onSubmit(draft)
      }
    }
  }

  return (
    <div className="hb-chat__dock">
      <div className="hb-chat__dock-inner">
        <ApprovalDock
          approvals={pendingApprovals}
          busy={busy || !canApprove}
          onDecision={onApprove}
        />

        {sessionError ? (
          <Banner
            variant="danger"
            action={
              <Button size="sm" variant="ghost" onClick={onDismissError}>
                {t('common.dismiss')}
              </Button>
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
                <Button size="sm" variant="primary" onClick={onLaunchAgent}>
                  {t('chat.startNewAgent')}
                </Button>
              ) : undefined
            }
          >
            {t('chat.sessionEndedBanner')}
          </Banner>
        ) : null}

        <div
          className={`hb-chat__composer-card${
            isExited ? ' hb-chat__composer-card--disabled' : ''
          }`}
        >
          {hasConfigTrigger ? (
            <div className="hb-chat__config-trigger-wrap">
              <Popover
                open={configOpen}
                onOpenChange={setConfigOpen}
                side="top"
                align="start"
                className="hb-chat__config-popover"
                trigger={
                  <button
                    type="button"
                    className="hb-chat__config-btn"
                    aria-label={t('chat.configToolbarAria')}
                    aria-expanded={configOpen}
                    title={t('chat.configToolbarAria')}
                    disabled={hasInteractiveConfig ? !canConfigure || updatingConfig : false}
                  >
                    <SlidersIcon size={14} aria-hidden />
                  </button>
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
                  {configOptions.length > 0 ? (
                    <ComposerConfigBar
                      options={configOptions}
                      disabled={!canConfigure}
                      updating={updatingConfig}
                      onChange={onConfigChange}
                    />
                  ) : trimmedModeLabel ? (
                    <span className="hb-chat__mode-pill">{trimmedModeLabel}</span>
                  ) : null}
                  {onResetConfig ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      title={t('prefs.resetHint')}
                      disabled={!canConfigure || updatingConfig}
                      onClick={() => void onResetConfig()}
                    >
                      {t('prefs.restore')}
                    </Button>
                  ) : null}
                </div>
              </Popover>
            </div>
          ) : null}

          <textarea
            ref={textareaRef}
            rows={1}
            enterKeyHint="send"
            className="hb-chat__textarea"
            placeholder={placeholder}
            aria-label={hint ?? placeholder}
            title={hint}
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={busy || !canSend}
          />

          <div className="hb-chat__composer-actions">
            {canInterrupt && !canSend ? (
              <button
                type="button"
                title={t('chat.stop')}
                aria-label={t('chat.stop')}
                className="hb-chat__primary-btn hb-chat__primary-btn--stop"
                disabled={busy}
                onClick={onStop}
              >
                <StopSquareIcon />
              </button>
            ) : (
              <button
                type="button"
                title={t('chat.send')}
                aria-label={t('chat.send')}
                className="hb-chat__primary-btn hb-chat__primary-btn--send"
                disabled={busy || !canSend || !draft.trim()}
                onClick={() => onSubmit(draft)}
              >
                <ArrowUpIcon />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
