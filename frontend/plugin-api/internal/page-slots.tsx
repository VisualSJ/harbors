import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export interface PageSelection {
  readonly id: string
  readonly host: string
  readonly sessionId?: string
}

export interface PageShellSlots {
  readonly navigation?: {
    readonly selection?: PageSelection
    readonly depth: number
    readonly open: (target: PageSelection, options?: { readonly replace?: boolean }) => boolean
    readonly clear?: (options?: { readonly push?: boolean }) => void
    readonly back: (steps?: number) => void
  }
  readonly active: boolean
  readonly overlay: boolean
  readonly sidebarHeader: HTMLElement | null
  readonly sidebarBody: HTMLElement | null
  readonly topbarTitle: HTMLElement | null
  readonly topbarActions: HTMLElement | null
  readonly onNavigate?: () => void
}

export const PageShellSlotsContext = createContext<PageShellSlots | null>(null)

export function usePageShellSlots(): PageShellSlots | null {
  return useContext(PageShellSlotsContext)
}

export function PageSlotPortal({
  slot,
  children
}: {
  readonly slot: HTMLElement | null | undefined
  readonly children: ReactNode
}) {
  const ctx = useContext(PageShellSlotsContext)
  if (!ctx?.active || !slot) return null
  return createPortal(children, slot)
}
