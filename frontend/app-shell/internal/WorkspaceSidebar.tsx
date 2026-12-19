import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { Button, CloseIcon, ColumnResize, TaskListIcon, useT } from '../../design-system/index.js'

export function SessionToggle({ open, toggle }: { open: boolean; toggle: () => void }) {
  const t = useT()
  const title = t(open ? 'tools.collapse' : 'tools.expand')
  return <Button size="sm" variant="ghost" aria-label={title} title={title} aria-expanded={open}
    aria-controls="hb-workspace-sidebar" onClick={toggle}><TaskListIcon size={16} aria-hidden /></Button>
}

export function WorkspaceSidebar({
  open,
  toggle,
  name,
  actions,
  overlay = false,
  rail,
  headerSlotRef,
  children
}: {
  open: boolean
  toggle: () => void
  name: string
  actions?: ReactNode
  overlay?: boolean
  rail?: ReactNode
  headerSlotRef?: (el: HTMLDivElement | null) => void
  children: ReactNode
}) {
  const t = useT()
  const panel = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (open && window.innerWidth <= 960) panel.current?.focus({ preventScroll: true })
  }, [open])
  const state = open ? 'open' : 'closed'
  return <>
    <button
      type="button"
      className="hb-session-scrim"
      data-state={overlay ? state : 'closed'}
      aria-label={t('tools.collapse')}
      aria-hidden={!overlay || !open}
      tabIndex={overlay && open ? 0 : -1}
      onClick={toggle}
    />
    <aside
      ref={panel}
      tabIndex={-1}
      id="hb-workspace-sidebar"
      className="hb-workspace-sidebar"
      data-overlay={overlay || undefined}
      data-state={state}
      data-folded={!overlay && !open ? 'true' : undefined}
      aria-hidden={!open}
      inert={!open}
      aria-label={t('tools.name')}
      onKeyDown={e => {
        if (e.key === 'Escape' && !e.defaultPrevented && window.innerWidth <= 960) toggle()
      }}
    >
      {overlay ? (
        <div className="hb-drawer-split">
          {rail}
          <div className="hb-drawer-list">
            <header className="hb-workspace-sidebar__header">
              <strong title={name}>{name}</strong>
              {headerSlotRef ? <div className="hb-workspace-sidebar__slot" ref={headerSlotRef} /> : null}
              {actions}
              <Button size="sm" variant="ghost" aria-label={t('common.close')} title={t('common.close')} onClick={toggle}>
                <CloseIcon size={16} aria-hidden />
              </Button>
            </header>
            {children}
          </div>
        </div>
      ) : (
        <div className="hb-workspace-sidebar__inner">
          <header className="hb-workspace-sidebar__header">
            <strong title={name}>{name}</strong>
            {headerSlotRef ? <div className="hb-workspace-sidebar__slot" ref={headerSlotRef} /> : null}
            {actions}
            <SessionToggle open={open} toggle={toggle} />
          </header>
          {children}
        </div>
      )}
    </aside>
    {open && !overlay && <ColumnResize name="sessions" label={t('tools.name')} min={236} max={380} initial={282} />}
  </>
}
