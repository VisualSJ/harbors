import { bindDialog } from '@itharbors/ui-primitives/behaviors/dialog'
import { createPortal } from 'react-dom'
import { useId, useLayoutEffect, useMemo, useRef } from 'react'
import { beginLayer } from './layer-motion.js'
import { connectForm } from './FormControls.js'
import type { FormEvent, ReactNode } from 'react'
import { CloseIcon } from './Icons.js'

import { useT } from './i18n.js'

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl'
export type ModalSurface = 'default' | 'security'

export interface ModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly title: ReactNode
  readonly subtitle?: ReactNode
  readonly headerLeading?: ReactNode
  readonly headerActions?: ReactNode
  readonly maximized?: boolean
  readonly footer?: ReactNode
  readonly size?: ModalSize
  readonly surface?: ModalSurface
  readonly closeOnBackdrop?: boolean
  readonly closeOnEscape?: boolean
  readonly restoreFocus?: boolean
  readonly closeLabel?: string
  readonly onSubmit?: (event: FormEvent<HTMLFormElement>) => void
  readonly className?: string
  readonly children: ReactNode
}

export function getModalClassName(
  size: ModalSize = 'md',
  surface: ModalSurface = 'default',
  className = '',
  maximized = false
): string {
  const parts = ['hb-modal', `hb-modal--${size}`]
  if (maximized) {
    parts.push('hb-modal--maximized')
  }
  if (surface === 'security') {
    parts.push('hb-modal--security')
  }
  if (className) {
    parts.push(className)
  }
  return parts.join(' ')
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  headerLeading,
  headerActions,
  maximized = false,
  footer,
  size = 'md',
  surface = 'default',
  closeOnBackdrop = true,
  closeOnEscape = true,
  restoreFocus = true,
  closeLabel,
  onSubmit,
  className = '',
  children
}: ModalProps) {
  const t = useT()
  const resolvedCloseLabel = closeLabel ?? t('common.close')
  const dialogClass = getModalClassName(size, surface, className, maximized)

  const titleId = useId()
  const subtitleId = useId()
  const latest = useRef({ onClose, closeOnEscape, closeOnBackdrop })
  latest.current = { onClose, closeOnEscape, closeOnBackdrop }
  // Keep ownership of the native top-layer element even when the caller
  // conditionally removes the whole component. React owns only its contents.
  const dialog = useMemo(() => open && typeof document !== 'undefined'
    ? document.createElement('dialog') : null, [open])
  useLayoutEffect(() => {
    if (!dialog) return
    dialog.setAttribute('aria-labelledby', titleId)
    if (subtitle !== undefined) dialog.setAttribute('aria-describedby', subtitleId)
    else dialog.removeAttribute('aria-describedby')
  }, [dialog, titleId, subtitleId, subtitle])
  useLayoutEffect(() => {
    if (!dialog) return
    delete dialog.dataset.layer
    dialog.className = 'hb-modal-positioner'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.appendChild(dialog)
    // Search owns its opener so navigation can take focus on selection.
    if (!restoreFocus && document.activeElement instanceof HTMLElement) document.activeElement.blur()
    const binding = bindDialog(dialog, {
      closeOnBackdrop: true,
      beforeClose(reason) {
        const guard = latest.current
        if ((reason === 'escape' && guard.closeOnEscape) ||
            (reason === 'backdrop' && guard.closeOnBackdrop)) guard.onClose()
        // The owner may refuse to close (busy, dirty draft, or a nested view).
        return false
      }
    })
    binding.open()
    const motion = beginLayer(dialog, 'dialog')
    const disconnect = motion.observe()
    return () => {
      disconnect()
      motion.measure()
      binding.dispose()
      // Strict Mode may remount this host within the same commit.
      dialog.removeAttribute('role')
      dialog.removeAttribute('aria-modal')
      dialog.removeAttribute('aria-labelledby')
      dialog.removeAttribute('aria-describedby')
      dialog.dataset.layer = 'dialog'
      dialog.className = 'hb-layer-exit'
      queueMicrotask(() => {
        if (dialog.open) return
        motion.exit(dialog)
      })
    }
  }, [dialog, restoreFocus])
  if (!dialog) return null
  const content = (
    <>
      <div className="hb-modal__header">
        <div className="hb-modal__header-main">
          {headerLeading ? <div className="hb-modal__header-leading">{headerLeading}</div> : null}
          <div className="hb-modal__title-group">
            <div id={titleId} className="hb-modal__title">{title}</div>
            {subtitle !== undefined ? (
              <div id={subtitleId} className="hb-modal__subtitle">
                {subtitle}
              </div>
            ) : null}
          </div>
        </div>
        <div className="hb-modal__header-actions">
          {headerActions}
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={onClose} aria-label={resolvedCloseLabel} title={resolvedCloseLabel}>
            <CloseIcon size={17} aria-hidden />
          </v-button>
        </div>
      </div>
      <div className="hb-modal__body">{children}</div>
      {footer !== undefined ? <div className="hb-modal__footer">{footer}</div> : null}
    </>
  )

  return createPortal(
    onSubmit
      ? <form ref={connectForm} className={dialogClass} onSubmit={onSubmit}>{content}</form>
      : <div className={dialogClass}>{content}</div>,
    dialog
  )
}

export function ConfirmDialog({ title, children, confirmLabel, onConfirm, onClose }: {
  title: string
  children: ReactNode
  confirmLabel: string
  onConfirm: () => void
  onClose: () => void
}) {
  const t = useT()
  return (
    <Modal open size="sm" title={title} onClose={onClose}
      footer={<>
        <v-button className="hb-btn hb-btn--secondary hb-btn--md" onClick={onClose}>{t('common.cancel')}</v-button>
        <v-button className="hb-btn hb-btn--primary hb-btn--md" onClick={() => { onClose(); onConfirm() }}>{confirmLabel}</v-button>
      </>}
    >
      {children}
    </Modal>
  )
}
