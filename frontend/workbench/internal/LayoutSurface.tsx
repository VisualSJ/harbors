import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  Button, ChevronDownIcon, CloseIcon, DropdownMenu, HomeIcon, MoreIcon, PanelHeaderSlotContext, StatusIcon, ChatIcon, TerminalIcon, useT,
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
  readonly home?: boolean
  readonly onClose?: () => void
  readonly onSelect: () => void
}

export interface ScopeTools {
  readonly trigger: ReactNode
  readonly render: (actions: ReactNode) => ReactNode
}

interface LayoutSurfaceProps {
  readonly layout: Layout
  readonly onChange: (next: Layout) => void
  readonly onClose: (id: string) => void
  readonly fullTitle?: (id: string) => string | undefined
  readonly scope?: (id: string) => string | undefined
  readonly statusDot?: (id: string) => ResourceStatusDot | undefined
  readonly home?: (id: string) => boolean
  readonly closable?: (id: string) => boolean
  readonly extraTabs?: (activeId: string, openTabIds: readonly string[]) => readonly ExtraScopeTab[]
  readonly scopeTools?: ScopeTools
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
  home,
  extraTabs,
  scopeTools,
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
    const opened = group.tabs.filter(id => scope?.(id) === current)
    const extra = extraTabs?.(active, opened) ?? []
    const tabs: ExtraScopeTab[] = opened.map(id => ({
      id,
      title: title(id),
      fullTitle: fullTitle?.(id),
      home: home?.(id),
      statusDot: statusDot?.(id),
      onSelect: () => focus(id),
      onClose: !closable || closable(id) ? () => onClose(id) : undefined
    }))
    tabs.push(...extra)
    tabs.sort((a, b) => Number(!!b.home) - Number(!!a.home))
    const movable = opened.filter(id => !home?.(id))
    const index = movable.indexOf(active)
    const move = (id: string, target: string) => {
      if (movable.includes(id) && movable.includes(target) && id !== target) {
        onChange(place(layout, id, group.id, 'center', group.tabs.indexOf(target)))
      }
    }
    const customItems = menuItems?.(active) ?? []
    const layoutItems: DropdownMenuItemSpec[] = []
    const earlier = movable[index - 1]
    const later = index >= 0 && movable[index + 1]
    if (earlier) layoutItems.push({
      id: 'earlier', label: t('layout.moveLeft'), onSelect: () => move(active, earlier)
    })
    if (later) layoutItems.push({
      id: 'later', label: t('layout.moveRight'), onSelect: () => move(active, later)
    })
    if (!home?.(active) && (!closable || closable(active))) {
      layoutItems.push({ id: 'close', label: t('layout.closeTab'), onSelect: () => onClose(active) })
    }
    const allMenuItems = [...customItems, ...layoutItems]
    const tools = current ? scopeTools : undefined
    const controls = (
      <>
        {actions?.(active)}
        <div className="hb-dock-bar__slot" ref={setSlot} />
        {allMenuItems.length > 0 && (
          <DropdownMenu
            trigger={
              <Button size="sm" variant="ghost" aria-label={t('layout.tabActions')} title={t('layout.tabActions')}>
                {tools ? <>{t('layout.tabActions')}<ChevronDownIcon size={13} aria-hidden /></> : <MoreIcon size={15} aria-hidden />}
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
            const Icon = tab.home ? HomeIcon : dot?.icon === 'terminal' ? TerminalIcon : ChatIcon
            const caption = tab.home ? t('bot.mainChat')
              : dot ? name.trim().split(/[。！？\n]|[.!?](?=\s|$)/, 1)[0] || name : name
            const label = tab.home && caption !== name ? caption + ' · ' + name : name
            return (
              <div key={id} className="hb-dock-tab" data-active={id === active} data-home={tab.home}>
                <button
                  role="tab" type="button" title={tab.home ? label : tab.fullTitle ?? name}
                  aria-label={tab.home || caption !== name ? label : undefined}
                  id={prefix + '-tab-' + id} aria-controls={opened.includes(id) ? prefix + '-view-' + id : undefined}
                  aria-selected={id === active} tabIndex={id === active ? 0 : -1}
                  onClick={tab.onSelect}
                  draggable={movable.includes(id)}
                  onDragStart={e => {
                    dragging.current = id
                    e.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragOver={e => { if (dragging.current && movable.includes(id)) e.preventDefault() }}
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
                  {(tab.home || dot) && (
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
          {tools ? tools.trigger : controls}
        </div>
      </div>
    )
    return { bar, sidebar: tools?.render(controls) }
  }

  const top = layout.focused ? header(layout.root) : null
  // Retain mounted panels and their drafts even when another scope or an empty project is selected.
  return (
    <>
    <div className="hb-dock" ref={surface} hidden={!layout.focused}>
      {top?.bar}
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
    {top?.sidebar}
    </>
  )
}
