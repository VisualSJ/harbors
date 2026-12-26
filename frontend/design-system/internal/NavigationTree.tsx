import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { TreeDisclosure } from './Disclosure.js'

// Connection-local state survives unmounting a left-hand list, never a host change.
export const NavigationMemory = createContext<Map<string, number> | null>(null)

export function useNavigationScroll(key: string) {
  const memory = useContext(NavigationMemory)
  const ref = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!memory || !el) return
    el.scrollTop = memory.get(key) ?? 0
    return () => { memory.set(key, el.scrollTop) }
  }, [key, memory])
  return ref
}

export function useNavigationGroup(key: string) {
  const memory = useContext(NavigationMemory)
  const [expanded, setExpanded] = useState(() => memory?.get(key) !== 0)
  return [expanded, (open: boolean) => {
    if (key) memory?.set(key, Number(open))
    setExpanded(open)
  }] as const
}

export function NavigationTree({ label, children }: { label: string; children: ReactNode }) {
  return <nav ref={useNavigationScroll(label)} className="hb-tree hb-navigation-tree" aria-label={label}>{children}</nav>
}

export function NavigationGroup({ label, memoryKey, open, onOpenChange, children }: {
  label: string
  memoryKey?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  children: ReactNode
}) {
  const [expanded, setExpanded] = useNavigationGroup(memoryKey ?? '')
  return <TreeDisclosure open={open ?? expanded} groupLabel={label}
    onOpenChange={next => { setExpanded(next); onOpenChange?.(next) }}
    triggerClassName="hb-disclosure__trigger" bodyClassName="hb-navigation-tree__items"
    summary={<span title={label}>{label}</span>}>
    {children}
  </TreeDisclosure>
}

interface NavigationItemProps {
  buttonData?: Record<`data-${string}`, string>
  label: string
  icon: ReactNode
  trailing?: ReactNode
  active?: boolean
  disabled?: boolean
  onSelect: () => void
}

export function SidebarFooterItem(props: NavigationItemProps) {
  return <div className="hb-tree hb-sidebar-footer"><NavigationItem {...props} /></div>
}

export function NavigationItem({ label, icon, trailing, active, disabled, onSelect, buttonData }: NavigationItemProps) {
  return <v-button {...buttonData} type="button" className="hb-tree-row" aria-current={active ? 'page' : undefined}
    disabled={disabled} onClick={onSelect}>
    {icon}<span title={label}>{label}</span>{trailing}
  </v-button>
}
