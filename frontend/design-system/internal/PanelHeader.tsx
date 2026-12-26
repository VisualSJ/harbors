import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export interface PanelHeaderSlot {
  readonly container: HTMLElement | null
  readonly active: boolean
}

export const PanelHeaderSlotContext = createContext<PanelHeaderSlot | null>(null)

export function PanelHeader({ title, subtitle, actions }: {
  readonly title: ReactNode
  readonly subtitle?: ReactNode
  readonly actions?: ReactNode
}) {
  const slot = useContext(PanelHeaderSlotContext)
  if (slot) {
    return slot.active && slot.container && actions !== undefined
      ? createPortal(actions, slot.container)
      : null
  }
  return (
    <header slot="header" className="hb-panel__header">
      <div className="hb-panel__title-group">
        <div className="hb-panel__title">{title}</div>
        {subtitle !== undefined ? <div className="hb-panel__subtitle">{subtitle}</div> : null}
      </div>
      {actions !== undefined ? <div className="hb-panel__actions">{actions}</div> : null}
    </header>
  )
}
