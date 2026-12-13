import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  Button, CloseIcon, DropdownMenu, MoreIcon, PanelHeaderSlotContext, StatusDot, useT,
  type DropdownMenuItemSpec
} from '../../design-system/index.js'
import type { ResourceStatusDot } from './host.js'
import { activate, place, type Layout, type TabGroup } from './layout.js'
import './layout.css'

export interface ExtraScopeTab {
  readonly id: string
  readonly title: string
  readonly fullTitle?: string
  readonly statusDot?: ResourceStatusDot
  readonly onSelect: () => void
}

interface LayoutSurfaceProps {
  readonly layout: Layout
  readonly onChange: (next: Layout) => void
  readonly onClose: (id: string) => void
  readonly fullTitle?: (id: string) => string | undefined
  readonly scope?: (id: string) => string | undefined
  readonly statusDot?: (id: string) => ResourceStatusDot | undefined
  readonly closable?: (id: string) => boolean
  readonly extraTabs?: (activeId: string, openTabIds: readonly string[]) => readonly ExtraScopeTab[]
  readonly tabTrailing?: (id: string) => ReactNode
  readonly menuItems?: (id: string) => readonly DropdownMenuItemSpec[]
  readonly actions?: (id: string) => ReactNode
  readonly title: (id: string) => string
  readonly renderPanel: (id: string, visible: boolean, focused: boolean) => ReactNode
}

export function LayoutSurface({
  layout,
  onChange,
  onClose,
  title,
  fullTitle,
  scope,
  statusDot,
  closable,
  extraTabs,
  tabTrailing,
  menuItems,
  actions,
  renderPanel
}: LayoutSurfaceProps) {
  const t = useT()
  const prefix = useId()
  const surface = useRef<HTMLDivElement>(null)
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  const dragging = useRef<string | null>(null)
  useLayoutEffect(() => {
    surface.current?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [layout.focused])

  if (layout.root?.kind !== 'group') return null
  const focus = (id: string) => onChange(activate(layout, id))

  function header(group: TabGroup) {
    const active = group.active
    const current = scope?.(active)
    const tabs = group.tabs.filter(id => scope?.(id) === current)
    const index = tabs.indexOf(active)
    const move = (id: string, target: string) => {
      if (tabs.includes(id) && id !== target) {
        onChange(place(layout, id, group.id, 'center', group.tabs.indexOf(target)))
      }
    }
    const extra = extraTabs?.(active, tabs) ?? []
    const customItems = menuItems?.(active) ?? []
    const layoutItems: DropdownMenuItemSpec[] = []
    const earlier = tabs[index - 1]
    const later = tabs[index + 1]
    if (earlier) layoutItems.push({
      id: 'earlier', label: t('layout.moveLeft'), onSelect: () => move(active, earlier)
    })
    if (later) layoutItems.push({
      id: 'later', label: t('layout.moveRight'), onSelect: () => move(active, later)
    })
    const allMenuItems = [...customItems, ...layoutItems]

    return (
      <div key={group.id} className="hb-dock-bar" data-focused="true">
        <div role="tablist" className="hb-dock-tabs" aria-label={title(active)}>
          {tabs.map((id, i) => {
            const name = title(id)
            const dot = statusDot?.(id)
            const canClose = closable ? closable(id) : true
            const closeLabel = t('workbench.close', { label: name })
            return (
              <div key={id} className="hb-dock-tab" data-active={id === active}>
                <button
                  role="tab" type="button" title={fullTitle?.(id) ?? name}
                  id={prefix + '-tab-' + id} aria-controls={prefix + '-view-' + id}
                  aria-selected={id === active} tabIndex={id === active ? 0 : -1}
                  onClick={() => focus(id)}
                  draggable
                  onDragStart={e => {
                    dragging.current = id
                    e.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragOver={e => { if (dragging.current) e.preventDefault() }}
                  onDrop={e => {
                    if (!dragging.current) return
                    e.preventDefault()
                    move(dragging.current, id)
                    dragging.current = null
                  }}
                  onDragEnd={() => { dragging.current = null }}
                  onKeyDown={e => {
                    if (e.key === 'Delete' && canClose) return onClose(id)
                    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                    e.preventDefault()
                    const next = (i + (e.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length
                    focus(tabs[next]!)
                    e.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
                  }}
                >
                  {dot ? <StatusDot tone={dot.tone} pulse={dot.pulse} title={dot.label} /> : null}
                  <span className="hb-dock-tab__label">{name}</span>
                </button>
                {canClose && (
                  <Button size="sm" variant="ghost" aria-label={closeLabel} title={closeLabel} onClick={() => onClose(id)}>
                    <CloseIcon size={13} />
                  </Button>
                )}
              </div>
            )
          })}
          {extra.map((item) => (
            <div key={'extra-' + item.id} className="hb-dock-tab" data-active="false">
              <button
                role="tab"
                type="button"
                title={item.fullTitle ?? item.title}
                aria-selected={false}
                tabIndex={-1}
                onClick={item.onSelect}
              >
                {item.statusDot ? (
                  <StatusDot
                    tone={item.statusDot.tone}
                    pulse={item.statusDot.pulse}
                    title={item.statusDot.label}
                  />
                ) : null}
                <span className="hb-dock-tab__label">{item.title}</span>
              </button>
            </div>
          ))}
          {tabTrailing?.(active) ? (
            <div className="hb-dock-tabs__trailing">{tabTrailing(active)}</div>
          ) : null}
        </div>
        <div className="hb-dock-bar__right">
          {actions?.(active)}
          <div className="hb-dock-bar__slot" ref={setSlot} />
          {allMenuItems.length > 0 && (
            <DropdownMenu
              trigger={
                <Button size="sm" variant="ghost" aria-label={t('layout.tabActions')} title={t('layout.tabActions')}>
                  <MoreIcon size={15} aria-hidden />
                </Button>
              }
              items={allMenuItems}
            />
          )}
        </div>
      </div>
    )
  }

  // Retain mounted panels and their drafts even when another scope or an empty project is selected.
  return (
    <div className="hb-dock" ref={surface} hidden={!layout.focused}>
      {layout.focused && header(layout.root)}
      {layout.root.tabs.map(id => {
        const visible = layout.focused === id
        return (
          <div
            key={id} id={prefix + '-view-' + id} role="tabpanel" aria-labelledby={prefix + '-tab-' + id}
            inert={!visible} className="hb-dock-panel"
          >
            <PanelHeaderSlotContext.Provider value={{ container: slot, active: visible }}>
              {renderPanel(id, visible, visible)}
            </PanelHeaderSlotContext.Provider>
          </div>
        )
      })}
    </div>
  )
}
