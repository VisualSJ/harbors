import { useState } from 'react'
import { t, useI18n, type HarborLocale } from '../../design-system/index.js'

export interface ReasoningDisclosureProps {
  readonly text: string
  readonly isActive: boolean
  readonly durationMs?: number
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

export function ReasoningDisclosure({ text, isActive, durationMs }: ReasoningDisclosureProps) {
  const { locale, t: translate } = useI18n()
  const [open, setOpen] = useState(false)
  const label = isActive ? translate('chat.thinking') : formatReasoningDuration(durationMs, locale)

  return (
    <div className="hb-chat-reasoning">
      <button
        type="button"
        className={`hb-chat-row hb-chat-reasoning__trigger${open ? ' hb-chat-row--open' : ''}`}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ChevronIcon open={open} />
        <span
          className={`hb-chat-reasoning__label${
            isActive ? ' hb-chat-reasoning__label--active' : ''
          }`}
        >
          {label}
        </span>
      </button>

      {open ? (
        <div className="hb-chat-reasoning__body">
          <div className="hb-chat-reasoning__content">{text}</div>
        </div>
      ) : null}
    </div>
  )
}
