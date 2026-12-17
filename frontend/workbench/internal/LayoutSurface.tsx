import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  Button, CloseIcon, DropdownMenu, MoreIcon, PanelHeaderSlotContext, StatusIcon, ChatIcon, TerminalIcon, useT,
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
  readonly onClose?: () => void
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
  readonly showTab?: (id: string) => boolean
  readonly beside?: string
  readonly onSplitChange?: (id?: string) => void
  readonly tabLeading?: ReactNode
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
  showTab, beside, onSplitChange,
  tabLeading,
  tabTrailing,
  menuItems,
  actions,
  renderPanel
}: LayoutSurfaceProps) {
  const t = useT()
  const prefix = useId()
  const surface = useRef<HTMLDivElement>(null)
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  const [sideSlot, setSideSlot] = useState<HTMLDivElement | null>(null)
  const dragging = useRef<string | null>(null)
  useLayoutEffect(() => {
    surface.current?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [layout.focused])

  const [wide, setWide] = useState(false)
  useLayoutEffect(() => {
    const node = surface.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setWide(!!entry && entry.contentRect.width >= 680))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  if (layout.root?.kind !== 'group') return null
  const split = wide && layout.focused && beside && beside !== layout.focused &&
    layout.root.tabs.includes(beside) && scope?.(beside) === scope?.(layout.focused) ? beside : undefined
  const focus = (id: string) => onChange(activate(layout, id))

  function header(group: TabGroup) {
    const active = group.active
    const current = scope?.(active)
    const opened = group.tabs.filter(id => scope?.(id) === current && (id === active || id === split || !showTab || showTab(id)))
    const extra = extraTabs?.(active, opened) ?? []
    const tabs: ExtraScopeTab[] = opened.map(id => ({
      id,
      title: title(id),
      fullTitle: fullTitle?.(id),
      statusDot: statusDot?.(id),
      onSelect: () => { if (id === split) onSplitChange?.(); focus(id) },
      onClose: !closable || closable(id) ? () => onClose(id) : undefined
    }))
    tabs.push(...extra)
    const index = opened.indexOf(active)
    const move = (id: string, target: string) => {
      if (opened.includes(id) && opened.includes(target) && id !== target) {
        onChange(place(layout, id, group.id, 'center', group.tabs.indexOf(target)))
      }
    }
    const customItems = menuItems?.(active) ?? []
    const layoutItems: DropdownMenuItemSpec[] = []
    if (wide && current && onSplitChange) layoutItems.push({
      id: 'split', label: t(beside ? 'tools.unsplit' : 'layout.splitRight'),
      onSelect: () => onSplitChange(beside ? undefined : active)
    })
    const earlier = opened[index - 1]
    const later = index >= 0 && opened[index + 1]
    if (earlier) layoutItems.push({
      id: 'earlier', label: t('layout.moveLeft'), onSelect: () => move(active, earlier)
    })
    if (later) layoutItems.push({
      id: 'later', label: t('layout.moveRight'), onSelect: () => move(active, later)
    })
    if (!closable || closable(active)) {
      layoutItems.push({ id: 'close', label: t('layout.closeTab'), onSelect: () => onClose(active) })
    }
    const allMenuItems = [...customItems, ...layoutItems]
    const controls = (
      <>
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
      </>
    )

    const bar = (
      <div key={group.id} className="hb-dock-bar" data-focused="true">
        {tabLeading && <div className="hb-dock-bar__leading">{tabLeading}</div>}
        <div role="tablist" className="hb-dock-tabs" aria-label={title(active)}>
          {tabs.map((tab, i) => {
            const { id, title: name, statusDot: dot } = tab
            const closeLabel = t('workbench.close', { label: name })
            const Icon = dot?.icon === 'terminal' ? TerminalIcon : ChatIcon
            const caption = dot ? name.trim().split(/[。！？\n]|[.!?](?=\s|$)/, 1)[0] || name : name
            return (
              <div key={id} className="hb-dock-tab" data-active={id === active}>
                <button
                  role="tab" type="button" title={tab.fullTitle ?? name}
                  aria-label={caption !== name ? name : undefined}
                  id={prefix + '-tab-' + id} aria-controls={opened.includes(id) ? prefix + '-view-' + id : undefined}
                  aria-selected={id === active} tabIndex={id === active ? 0 : -1}
                  onClick={tab.onSelect}
                  draggable={opened.includes(id)}
                  onDragStart={e => {
                    dragging.current = id
                    e.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragOver={e => { if (dragging.current && opened.includes(id)) e.preventDefault() }}
                  onDrop={e => {
                    if (!dragging.current) return
                    e.preventDefault()
                    move(dragging.current, id)
                    dragging.current = null
                  }}
                  onDragEnd={() => { dragging.current = null }}
                  onKeyDown={e => {
                    if (e.key === 'Delete') return tab.onClose?.()
                    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                    e.preventDefault()
                    const next = tabs[(i + (e.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length]!
                    next.onSelect()
                    requestAnimationFrame(() => surface.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus())
                  }}
                >
                  {dot && (
                    <StatusIcon tone={dot?.tone} pulse={dot?.pulse} title={dot?.label}>
                      <Icon size={15} aria-hidden />
                    </StatusIcon>
                  )}
                  <span className="hb-dock-tab__label">{caption}</span>
                </button>
                {tab.onClose && (
                  <Button size="sm" variant="ghost" aria-label={closeLabel} title={closeLabel} onClick={tab.onClose}>
                    <CloseIcon size={13} />
                  </Button>
                )}
              </div>
            )
          })}
          {tabTrailing?.(active) ? (
            <div className="hb-dock-tabs__trailing">{tabTrailing(active)}</div>
          ) : null}
        </div>
        <div className="hb-dock-bar__right">
          {controls}
        </div>
      </div>
    )
    return bar
  }

  const top = layout.focused ? header(layout.root) : null
  // Retain mounted panels and their drafts even when another scope or an empty project is selected.
  return (
    <div className="hb-dock" data-split={!!split} ref={surface} hidden={!layout.focused}>
      {top}
      {wide && beside && layout.focused === beside && <button className="hb-split-hint"
        onClick={() => onSplitChange?.()}>{t('tools.splitHint')} ×</button>}
      {split && <div className="hb-split-title">
        <span title={title(split)}>{title(split)}</span>
        <div className="hb-dock-bar__slot" ref={setSideSlot} />
        <Button size="sm" variant="ghost" title={t('tools.unsplit')} aria-label={t('tools.unsplit')}
          onClick={() => onSplitChange?.()}><CloseIcon size={14} /></Button>
      </div>}
      {layout.root.tabs.map(id => {
        const focused = layout.focused === id
        const visible = focused || split === id
        return (
          <div
            key={id} id={prefix + '-view-' + id} role="tabpanel" aria-labelledby={prefix + '-tab-' + id}
            inert={!visible} data-beside={id === split} className="hb-dock-panel"
          >
            <PanelHeaderSlotContext.Provider value={{ container: id === split ? sideSlot : slot, active: visible }}>
              {renderPanel(id, visible, focused)}
            </PanelHeaderSlotContext.Provider>
          </div>
        )
      })}
    </div>
  )
}
