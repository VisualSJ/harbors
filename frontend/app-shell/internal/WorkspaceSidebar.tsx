import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { Button, ColumnResize, TaskListIcon, useT } from '../../design-system/index.js'

export function SessionToggle({ open, toggle }: { open: boolean; toggle: () => void }) {
  const t = useT()
  const title = t(open ? 'tools.collapse' : 'tools.expand')
  return <Button size="sm" variant="ghost" aria-label={title} title={title} aria-expanded={open}
    aria-controls="hb-workspace-sidebar" onClick={toggle}><TaskListIcon size={16} aria-hidden /></Button>
}

export function WorkspaceSidebar({ open, toggle, name, actions, children }: {
  open: boolean; toggle: () => void; name: string; actions: ReactNode; children: ReactNode
}) {
  const t = useT()
  const panel = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (open && window.innerWidth <= 960) panel.current?.focus({preventScroll: true})
  }, [open])
  return <>
    {open && <button className="hb-session-scrim" aria-label={t('tools.collapse')} onClick={toggle} />}
    <aside ref={panel} tabIndex={-1} id="hb-workspace-sidebar" className="hb-workspace-sidebar" hidden={!open}
      aria-label={t('tools.name')} onKeyDown={e => {
        if (e.key === 'Escape' && !e.defaultPrevented && window.innerWidth <= 960) toggle()
      }}>
      <header className="hb-workspace-sidebar__header">
        <strong title={name}>{name}</strong>
        {actions}
        <SessionToggle open={open} toggle={toggle} />
      </header>
      {children}
    </aside>
    {open && <ColumnResize name="sessions" label={t('tools.name')} min={236} max={380} initial={282} />}
  </>
}
