import { useRef, type ReactNode } from 'react'
import { CloseIcon, bindSplit, useDrawerMotion, useT } from '../../design-system/index.js'

function resizeSessions(handle: HTMLElement | null) {
  if (!handle) return
  const key = 'harbor.width.sessions'
  const initial = Number(localStorage.getItem(key)) || 282
  return bindSplit(handle, initial, {
    min: 236, max: 380, step: 12, reset: 282,
    unit: 'px', property: '--sessions-width',
    onChange: width => localStorage.setItem(key, String(width))
  })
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
  const scrim = useRef<HTMLElementTagNameMap['v-button']>(null)
  useDrawerMotion(panel, open && overlay, 'drawer', scrim)
  const content = (
    <v-panel padding="none" className={`hb-panel ${overlay ? 'hb-drawer-list' : 'hb-workspace-sidebar__inner'}`}>
      <header slot="header" className="hb-workspace-sidebar__header">
        <strong title={name}>{name}</strong>
        {headerSlotRef && <div className="hb-workspace-sidebar__slot" ref={headerSlotRef} />}
        {actions}
        {overlay && <v-button data-drawer-close className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" aria-label={t('common.close')} title={t('common.close')} onClick={toggle}>
          <CloseIcon size={16} aria-hidden />
        </v-button>}
      </header>
      <div className="hb-panel__body">{children}</div>
    </v-panel>
  )
  const state = open ? 'open' : 'closed'
  return <>
    <v-button
      type="button"
      ref={scrim}
      className="hb-session-scrim"
      data-state={overlay ? state : 'closed'}
      aria-label={t('tools.collapse')}
      aria-hidden={!overlay || !open ? 'true' : undefined}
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
        if (e.key !== 'Escape' || e.defaultPrevented || e.repeat || e.nativeEvent.isComposing ||
            e.keyCode === 229 || !overlay || !open) return
        e.preventDefault()
        toggle()
      }}
    >
      {overlay ? <div className="hb-drawer-split">{rail}{content}</div> : content}
    </aside>
    {open && !overlay && <v-divider ref={resizeSessions} className="hb-column-resize"
      orientation="vertical" aria-label={t('tools.name')} />}
  </>
}
