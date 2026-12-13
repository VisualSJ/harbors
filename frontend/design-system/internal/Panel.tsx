import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export interface PanelHeaderSlot {
  readonly container: HTMLElement | null
  readonly active: boolean
}

export const PanelHeaderSlotContext = createContext<PanelHeaderSlot | null>(null)

export interface PanelProps {
  readonly title?: ReactNode
  readonly subtitle?: ReactNode
  readonly actions?: ReactNode
  readonly padded?: boolean
  readonly className?: string
  readonly children: ReactNode
}

export function Panel({
  title,
  subtitle,
  actions,
  padded = false,
  className = '',
  children
}: PanelProps) {
  const slot = useContext(PanelHeaderSlotContext)
  const hasHeader =
    slot === null && (title !== undefined || subtitle !== undefined || actions !== undefined)
  return (
    <section className={`hb-panel${className ? ` ${className}` : ''}`}>
      {slot !== null && slot.active && slot.container && actions !== undefined
        ? createPortal(actions, slot.container)
        : null}
      {hasHeader ? (
        <header className="hb-panel__header">
          <div className="hb-panel__title-group">
            {title !== undefined ? <div className="hb-panel__title">{title}</div> : null}
            {subtitle !== undefined ? <div className="hb-panel__subtitle">{subtitle}</div> : null}
          </div>
          {actions !== undefined ? <div className="hb-panel__actions">{actions}</div> : null}
        </header>
      ) : null}
      <div className={`hb-panel__body${padded ? ' hb-panel__body--padded' : ''}`}>{children}</div>
    </section>
  )
}
