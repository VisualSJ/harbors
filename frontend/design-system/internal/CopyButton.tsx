import { useEffect, useRef, useState } from 'react'

import { useT } from './i18n.js'

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'success' | 'danger'
type ButtonSize = 'sm' | 'md'

export interface CopyButtonProps {
  readonly text: string
  readonly label?: string
  readonly copiedLabel?: string
  readonly size?: ButtonSize
  readonly variant?: ButtonVariant
  readonly resetMs?: number
  readonly ariaLabel?: string
  readonly disabled?: boolean
  readonly className?: string
  readonly onCopied?: () => void
}

export function resolveCopyButtonLabel(
  copied: boolean,
  label = 'Copy',
  copiedLabel = 'Copied'
): string {
  return copied ? copiedLabel : label
}

function CopyGlyph() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.75" />
      <path d="M3.25 10.75H2.75a1.5 1.5 0 0 1-1.5-1.5v-6.5a1.5 1.5 0 0 1 1.5-1.5h6.5a1.5 1.5 0 0 1 1.5 1.5v.5" />
    </svg>
  )
}

function CheckGlyph() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
    </svg>
  )
}

export function showManualCopy(text: string) {
  const dialog = document.createElement('dialog')
  const area = document.createElement('textarea')
  area.readOnly = true
  area.value = text
  const close = document.createElement('button')
  close.textContent = '关闭 / Close'
  close.onclick = () => dialog.close()
  dialog.onclose = () => dialog.remove()
  dialog.append('请手动复制 / Copy selection', area, close)
  document.body.append(dialog)
  dialog.showModal()
  area.select()
}

export function CopyButton({
  text,
  label,
  copiedLabel,
  size = 'sm',
  variant = 'ghost',
  resetMs = 1600,
  ariaLabel,
  disabled = false,
  className = '',
  onCopied
}: CopyButtonProps) {
  const t = useT()
  const resolvedLabel = label ?? t('common.copy')
  const resolvedCopiedLabel = copiedLabel ?? t('common.copied')
  const [result, setResult] = useState<'idle' | 'copied' | 'failed'>('idle')
  const copied = result === 'copied'
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
      }
    }
  }, [])

  const handleCopy = async () => {
    if (!text || disabled) return
    if (window.__harborSession) {
      showManualCopy(text)
      return
    }
    let success = false
    try {
      await navigator.clipboard.writeText(text)
      success = true
    } catch {
      // Clipboard access can be denied by the browser.
    }
    setResult(success ? 'copied' : 'failed')
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setResult('idle'), resetMs)
    if (success) onCopied?.()
  }

  const feedback = result === 'failed' ? t('common.copyFailed') : resolvedLabel
  const classes = ['hb-copy-btn', copied ? 'hb-copy-btn--copied' : '', className]
    .filter(Boolean)
    .join(' ')

  const computedAriaLabel =
    result === 'idle' ? ariaLabel ?? resolvedLabel : resolveCopyButtonLabel(copied, feedback, resolvedCopiedLabel)

  return (
    <v-button className={`hb-btn hb-btn--${variant} hb-btn--${size} ${classes}`}
      size={size}
      disabled={disabled || !text}
      aria-live="polite"
      aria-label={computedAriaLabel}
      onClick={handleCopy}
    >
      <span className="hb-copy-btn__grid">
        <span
          className={`hb-copy-btn__layer${copied ? ' hb-copy-btn__layer--hidden' : ''}`}
          aria-hidden={copied || undefined}
        >
          <CopyGlyph />
          <span>{feedback}</span>
        </span>
        <span
          className={`hb-copy-btn__layer${copied ? '' : ' hb-copy-btn__layer--hidden'}`}
          aria-hidden={!copied || undefined}
        >
          <CheckGlyph />
          <span>{resolvedCopiedLabel}</span>
        </span>
      </span>
    </v-button>
  )
}
