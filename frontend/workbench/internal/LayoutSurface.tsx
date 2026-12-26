import { useId, useState, type ReactNode } from 'react'
import {
  Badge, DropdownMenu, MoreIcon, PanelHeaderSlotContext, StatusDot, useT,
  type DropdownMenuItemSpec
} from '../../design-system/index.js'
import type { ResourceStatusDot } from './host.js'
import type { Layout, TabGroup } from './layout.js'
import './layout.css'

interface LayoutSurfaceProps {
  readonly layout: Layout
  readonly onChange: (next: Layout) => void
  readonly onClose?: (id: string) => void
  readonly fullTitle?: (id: string) => string | undefined
  readonly subtitle?: (id: string) => string | undefined
  readonly scope?: (id: string) => string | undefined
  readonly statusDot?: (id: string) => ResourceStatusDot | undefined
  readonly tabLeading?: ReactNode
  readonly headerLeading?: (id: string) => ReactNode
  readonly menuItems?: (id: string) => readonly DropdownMenuItemSpec[]
  readonly actions?: (id: string) => ReactNode
  readonly title: (id: string) => string
  readonly renderPanel: (id: string, visible: boolean, focused: boolean) => ReactNode
}

export function LayoutSurface({
  layout,
  title,
  fullTitle,
  subtitle,
  statusDot,
  tabLeading,
  headerLeading,
  menuItems,
  actions,
  renderPanel
}: LayoutSurfaceProps) {
  const t = useT()
  const prefix = useId()
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)

  if (layout.root?.kind !== 'group') return null

  function header(group: TabGroup) {
    const active = group.active
    const name = title(active)
    const meta = subtitle?.(active)
    const dot = statusDot?.(active)
    const showStatusDot = Boolean(dot && dot.tone !== 'idle' && dot.tone !== 'muted')
    const isEnded = dot?.tone === 'muted'
    const caption = dot ? name.trim().split(/[。！？\n]|[.!?](?=\s|$)/, 1)[0] || name : name
    const allMenuItems = menuItems?.(active) ?? []
    const singleAction = allMenuItems.length === 1 ? allMenuItems[0] : undefined

    return (
      <div key={group.id} className="hb-dock-bar" data-focused="true">
        {tabLeading && (
          <>
            <div className="hb-dock-bar__leading">{tabLeading}</div>
            <span className="hb-dock-bar__divider" aria-hidden="true" />
          </>
        )}
        <div
          id={prefix + '-header-' + active}
          className="hb-dock-header"
          title={fullTitle?.(active) ?? name}
        >
          {headerLeading?.(active)}
          {showStatusDot && dot ? (
            <StatusDot tone={dot.tone} pulse={dot.pulse} />
          ) : null}
          <span className="hb-dock-header__title">{caption}</span>
          {isEnded && dot?.label ? (
            <Badge variant="neutral">{dot.label}</Badge>
          ) : null}
          {meta ? <span className="hb-dock-header__meta">{meta}</span> : null}
        </div>
        <div className="hb-dock-bar__right">
          {actions?.(active)}
          <div className="hb-dock-bar__slot" ref={setSlot} />
          {singleAction ? (
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm"
              disabled={singleAction.disabled} onClick={singleAction.onSelect}>
              {singleAction.label}
            </v-button>
          ) : allMenuItems.length > 1 && (
            <DropdownMenu
              trigger={
                <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" aria-label={t('layout.tabActions')} title={t('layout.tabActions')}>
                  <MoreIcon size={15} aria-hidden />
                </v-button>
              }
              items={[...allMenuItems]}
            />
          )}
        </div>
      </div>
    )
  }

  const top = layout.focused ? header(layout.root) : null
  // Retain mounted panels and their drafts even when another scope or an empty project is selected.
  return (
    <div className="hb-dock" hidden={!layout.focused}>
      {top}
      {layout.root.tabs.map(id => {
        const focused = layout.focused === id
        return (
          <div
            key={id}
            id={prefix + '-view-' + id}
            role="region"
            aria-label={title(id)}
            inert={!focused}
            className="hb-dock-panel"
          >
            <PanelHeaderSlotContext.Provider value={{ container: slot, active: focused }}>
              {renderPanel(id, focused, focused)}
            </PanelHeaderSlotContext.Provider>
          </div>
        )
      })}
    </div>
  )
}
