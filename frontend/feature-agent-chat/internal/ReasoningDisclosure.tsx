import { useState } from 'react'
import { t, useI18n, type HarborLocale } from '../../design-system/index.js'
import { formatLiveWholeSeconds, useLiveElapsedMs } from './live-elapsed.js'

export interface ReasoningDisclosureProps {
  readonly text: string
  readonly isActive: boolean
  readonly startedAtMs?: number
  readonly durationMs?: number
  readonly inWorkBlock?: boolean
  readonly showExcerpt?: boolean
  readonly open?: boolean
  readonly onToggle?: () => void
}

export function extractLatestThinkingLine(text: string): string {
  if (!text) return ''
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i]!.trim()
    if (!raw || /^(?:```.*|---+|___+|\*\*\*+)$/.test(raw)) continue
    const cleaned = raw
      .replace(/^(?:#{1,6}|[-*+]|>|\d+\.)\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned) return cleaned
  }
  return ''
}

export function formatReasoningDuration(durationMs?: number, locale: HarborLocale = 'en'): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) {
    return t('reasoning.thought', undefined, locale)
  }
  if (durationMs < 100) {
    return t('reasoning.thoughtSeconds', { seconds: '0.1' }, locale)
  }
  const seconds = durationMs / 1000
  if (seconds < 60) {
    return t('reasoning.thoughtSeconds', { seconds: seconds.toFixed(1) }, locale)
  }
  const mins = Math.floor(seconds / 60)
  const remSecs = Math.round(seconds % 60)
  return remSecs > 0
    ? t('reasoning.thoughtMinutesSeconds', { mins, secs: remSecs }, locale)
    : t('reasoning.thoughtMinutes', { mins }, locale)
}

function ChevronIcon({ open }: { readonly open: boolean }) {
  return (
    <svg
      className={`hb-chat-row__chevron${open ? ' hb-chat-row__chevron--open' : ''}`}
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.25 2.75 7.5 6l-3.25 3.25" />
    </svg>
  )
}

function ThinkingIcon({ active }: { readonly active: boolean }) {
  return (
    <svg
      className={`hb-chat-reasoning__icon${active ? ' hb-chat-reasoning__icon--active' : ''}`}
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.5 11.5c-1.4-.8-2.2-2.2-2.2-3.8C2.3 4.8 4.9 2.6 8 2.6s5.7 2.2 5.7 5.1-2.6 5.1-5.7 5.1c-.8 0-1.6-.15-2.3-.42L3 13.4l1.5-1.9Z" />
    </svg>
  )
}

export function ReasoningDisclosure({
  text,
  isActive,
  startedAtMs,
  durationMs,
  inWorkBlock = false,
  showExcerpt = false,
  open: controlledOpen,
  onToggle
}: ReasoningDisclosureProps) {
  const { locale, t: translate } = useI18n()
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const liveElapsedMs = useLiveElapsedMs(isActive, startedAtMs)

  const open = controlledOpen ?? uncontrolledOpen
  const handleToggle = () => {
    if (onToggle) {
      onToggle()
      return
    }
    setUncontrolledOpen((prev) => !prev)
  }

  const effectiveDurationMs =
    durationMs ?? (!isActive && liveElapsedMs > 0 ? liveElapsedMs : undefined)
  const label = isActive
    ? liveElapsedMs >= 1000
      ? translate('reasoning.thinkingDuration', { duration: formatLiveWholeSeconds(liveElapsedMs) })
      : translate('chat.thinking')
    : formatReasoningDuration(effectiveDurationMs, locale)

  const excerpt = showExcerpt ? extractLatestThinkingLine(text) : ''

  return (
    <div className={`hb-chat-reasoning${inWorkBlock ? ' hb-chat-reasoning--in-workblock' : ''}`}>
      <button
        type="button"
        className={`hb-chat-row hb-chat-reasoning__trigger${open ? ' hb-chat-row--open' : ''}`}
        aria-expanded={open}
        onClick={handleToggle}
      >
        <ChevronIcon open={open} />
        {inWorkBlock ? <ThinkingIcon active={isActive} /> : null}
        <span
          className={`hb-chat-reasoning__label hb-tabular${
            isActive ? ' hb-chat-reasoning__label--active' : ''
          }`}
        >
          {label}
        </span>
        {excerpt ? (
          <span className="hb-chat-reasoning__excerpt" title={excerpt}>
            {excerpt}
          </span>
        ) : null}
      </button>

      {open ? (
        <div className="hb-chat-reasoning__body">
          <div className="hb-chat-reasoning__content">{text}</div>
        </div>
      ) : null}
    </div>
  )
}
