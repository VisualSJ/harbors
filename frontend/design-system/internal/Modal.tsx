import { Dialog as RadixDialog } from 'radix-ui'
import type { FormEvent, ReactNode } from 'react'
import { CloseIcon } from './Icons.js'
import { Button } from './Button.js'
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
  closeLabel,
  onSubmit,
  className = '',
  children
}: ModalProps) {
  const t = useT()
  const resolvedCloseLabel = closeLabel ?? t('common.close')
  const dialogClass = getModalClassName(size, surface, className, maximized)

  const content = (
    <>
      <div className="hb-modal__header">
        <div className="hb-modal__header-main">
          {headerLeading ? <div className="hb-modal__header-leading">{headerLeading}</div> : null}
          <div className="hb-modal__title-group">
            <RadixDialog.Title className="hb-modal__title">{title}</RadixDialog.Title>
            {subtitle !== undefined ? (
              <RadixDialog.Description className="hb-modal__subtitle">
                {subtitle}
              </RadixDialog.Description>
            ) : null}
          </div>
        </div>
        <div className="hb-modal__header-actions">
          {headerActions}
          <RadixDialog.Close asChild>
            <Button size="sm" variant="ghost" aria-label={resolvedCloseLabel} title={resolvedCloseLabel}>
              <CloseIcon size={17} aria-hidden />
            </Button>
          </RadixDialog.Close>
        </div>
      </div>
      <div className="hb-modal__body">{children}</div>
      {footer !== undefined ? <div className="hb-modal__footer">{footer}</div> : null}
    </>
  )

  return (
    <RadixDialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onClose()
        }
      }}
    >
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="hb-modal-backdrop" />
        <RadixDialog.Content
          className="hb-modal-positioner"
          aria-describedby={subtitle !== undefined ? undefined : undefined}
          onEscapeKeyDown={(event) => {
            if (!closeOnEscape) {
              event.preventDefault()
            }
          }}
          onPointerDownOutside={(event) => {
            if (!closeOnBackdrop) {
              event.preventDefault()
            }
          }}
          onInteractOutside={(event) => {
            if (!closeOnBackdrop) {
              event.preventDefault()
            }
          }}
        >
          {onSubmit ? (
            <form className={dialogClass} onSubmit={onSubmit}>
              {content}
            </form>
          ) : (
            <div className={dialogClass}>{content}</div>
          )}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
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
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" onClick={() => { onClose(); onConfirm() }}>{confirmLabel}</Button>
      </>}
    >
      {children}
    </Modal>
  )
}
