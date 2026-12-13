import { useCallback, useId, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import {
  Button, CloseIcon, DropdownMenu, MoreIcon, PanelHeaderSlotContext, StatusDot, useT,
  type DropdownMenuItemSpec
} from '../../design-system/index.js'
import type { ResourceStatusDot } from './host.js'
import {
  activate, focusedGroup, maximize, place, resize,
  type Layout, type LayoutNode, type Placement, type Split, type TabGroup
} from './layout.js'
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

type Size = { width: number; height: number }
type Rect = Size & { left: number; top: number }
type GroupBox = { group: TabGroup; rect: Rect }
type Divider = { split: Split; parent: Rect; rect: Rect }
type Drop = { target: string; side: Placement; index?: number; preview: Rect }

const TOUCH = typeof matchMedia !== 'undefined' && matchMedia('(any-pointer: coarse)').matches
const BAR = TOUCH ? 36 : 34
const GAP = TOUCH ? 8 : 5
const MINIMUM: Size = { width: 260, height: 180 }

// Clamp the drawn size, never the saved ratios, when a narrow window needs scrolling.
function measure(node: LayoutNode, viewport: Size, maximized: string | null) {
  const sizes = new Map<LayoutNode, Size>()
  const groups: GroupBox[] = []
  const dividers: Divider[] = []
  function minimum(n: LayoutNode): Size {
    let size: Size
    if (n.kind === 'group') {
      size = MINIMUM
    } else {
      const a = minimum(n.first)
      const b = minimum(n.second)
      size = {
        width: n.axis === 'x' ? a.width + b.width + GAP : Math.max(a.width, b.width),
        height: n.axis === 'y' ? a.height + b.height + GAP : Math.max(a.height, b.height)
      }
    }
    sizes.set(n, size)
    return size
  }
  const min = maximized ? MINIMUM : minimum(node)
  const bounds = {
    left: 0, top: 0,
    width: Math.max(viewport.width, min.width),
    height: Math.max(viewport.height, min.height)
  }

  function divide(n: LayoutNode, box: Rect) {
    if (n.kind === 'group') {
      groups.push({ group: n, rect: box })
      return
    }
    if (maximized) {
      divide(n.first, box)
      divide(n.second, box)
      return
    }
    const dimension = n.axis === 'x' ? 'width' : 'height'
    const offset = n.axis === 'x' ? 'left' : 'top'
    const span = box[dimension] - GAP
    const length = Math.max(sizes.get(n.first)![dimension],
      Math.min(Math.round(n.ratio * span), span - sizes.get(n.second)![dimension]))
    const boundary = box[offset] + length
    dividers.push({ split: n, parent: box, rect: { ...box, [dimension]: GAP, [offset]: boundary } })
    divide(n.first, { ...box, [dimension]: length })
    divide(n.second, { ...box, [offset]: boundary + GAP, [dimension]: span - length })
  }
  divide(node, bounds)
  return { groups, dividers, bounds }
}

function dropTarget(
  event: PointerEvent, surface: HTMLDivElement, groups: GroupBox[], source: string
): Drop | null {
  const bounds = surface.getBoundingClientRect()
  const x = event.clientX - bounds.left
  const y = event.clientY - bounds.top
  const hit = groups.find(({ rect: r }) =>
    x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height
  )
  if (!hit) return null
  const { group, rect } = hit
  const target = group.id
  if (y - rect.top <= BAR) {
    const tab = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-tab-index]')
    if (!tab) return { target, side: 'center', index: group.tabs.length, preview: { ...rect, height: BAR } }
    const edge = tab.getBoundingClientRect()
    const after = event.clientX > edge.left + edge.width / 2
    const gap = Number(tab.dataset.tabIndex) + Number(after)
    const from = group.tabs.indexOf(source)
    const index = from >= 0 && from < gap ? gap - 1 : gap
    const left = (after ? edge.right : edge.left) - bounds.left - 1
    return { target, side: 'center', index, preview: { left, top: rect.top, width: 3, height: BAR } }
  }
  const u = (x - rect.left) / rect.width
  const v = (y - rect.top - BAR) / (rect.height - BAR)
  const nearest = Math.min(u, 1 - u, v, 1 - v)
  const side = nearest > 0.24 ? 'center' :
    nearest === u ? 'left' : nearest === 1 - u ? 'right' : nearest === v ? 'top' : 'bottom'
  if (group.tabs.length === 1 && group.active === source) return null
  const preview = { ...rect }
  if (side === 'left' || side === 'right') preview.width /= 2
  if (side === 'top' || side === 'bottom') preview.height /= 2
  if (side === 'right') preview.left += preview.width
  if (side === 'bottom') preview.top += preview.height
  return { target, side, preview }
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
  const viewport = useRef<HTMLDivElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size>({ width: 0, height: 0 })
  const [preview, setPreview] = useState<Rect | null>(null)
  const [slotNodes, setSlotNodes] = useState<Readonly<Record<string, HTMLDivElement | null>>>({})
  const drag = useRef<{ id: string; x: number; y: number; moving: boolean } | null>(null)
  const skipClick = useRef(false)

  const slotRefs = useRef(new Map<string, (node: HTMLDivElement | null) => void>())
  const bindSlot = useCallback((groupId: string) => {
    let callback = slotRefs.current.get(groupId)
    if (!callback) {
      callback = (node: HTMLDivElement | null) => {
        setSlotNodes((current) => (current[groupId] === node ? current : { ...current, [groupId]: node }))
      }
      slotRefs.current.set(groupId, callback)
    }
    return callback
  }, [])

  useLayoutEffect(() => {
    const element = viewport.current
    if (!element) return
    const update = () => setSize({ width: element.clientWidth, height: element.clientHeight })
    const observer = new ResizeObserver(update)
    observer.observe(element)
    update()
    return () => observer.disconnect()
  }, [])

  const activeGroup = focusedGroup(layout)
  useLayoutEffect(() => {
    surface.current?.querySelector('[data-focused="true"] [aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [layout.focused, layout.maximized, activeGroup])

  if (!layout.root) return null
  const { groups, dividers, bounds } = measure(layout.root, size, layout.maximized)
  const shown = groups.filter(({ group }) => !layout.maximized || layout.maximized === group.id)
  const focus = (id: string) => {
    if (layout.focused !== id) onChange(activate(layout, id))
  }
  const resetDrag = () => {
    drag.current = null
    setPreview(null)
  }
  const track = (event: PointerEvent, finish: boolean) => {
    const start = drag.current
    if (!surface.current || !start || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    if (!start.moving && Math.hypot(start.x - event.clientX, start.y - event.clientY) < 5) return
    start.moving = true
    const drop = dropTarget(event, surface.current, shown, start.id)
    if (!finish) {
      setPreview(drop?.preview ?? null)
      return
    }
    skipClick.current = true
    resetDrag()
    if (drop) onChange(place(layout, start.id, drop.target, drop.side, drop.index))
  }

  function header(box: GroupBox) {
    const { group, rect } = box
    const active = group.active
    const current = scope?.(active)
    const tabs = group.tabs.filter(id => scope?.(id) === current)
    const index = group.tabs.indexOf(active)
    const groupIndex = groups.indexOf(box)
    const peer = groups[groupIndex + 1] ?? groups[groupIndex - 1]
    const canSplit = group.tabs.length > 1
    const move = (side: Placement, position?: number) => onChange(place(layout, active, group.id, side, position))
    const toggle = () => onChange(maximize(layout, layout.maximized ? null : group.id))
    const expandLabel = t(layout.maximized ? 'layout.restore' : 'layout.maximize')
    const extra = extraTabs?.(active, tabs) ?? []
    const customItems = menuItems?.(active) ?? []
    const layoutItems: DropdownMenuItemSpec[] = [
      ...group.tabs.filter(id => !tabs.includes(id)).map(id => ({
        id: 'focus-' + id, label: fullTitle?.(id) ?? title(id), onSelect: () => focus(id)
      })),
      ...(canSplit ? [
        { id: 'right', label: t('layout.splitRight'), onSelect: () => move('right') },
        { id: 'below', label: t('layout.splitBelow'), onSelect: () => move('bottom') }
      ] : []),
      ...(groups.length > 1 ? [
        { id: 'maximize', label: expandLabel, onSelect: toggle },
        { id: 'merge', label: t('layout.merge'), onSelect: () => onChange(place(layout, active, peer?.group.id)) }
      ] : []),
      ...(index >= 1 ? [{ id: 'earlier', label: t('layout.moveLeft'), onSelect: () => move('center', index - 1) }] : []),
      ...(index < group.tabs.length - 1 ? [{ id: 'later', label: t('layout.moveRight'), onSelect: () => move('center', index + 1) }] : [])
    ]
    const allMenuItems = [...customItems, ...layoutItems]

    return (
      <div key={group.id} className="hb-dock-bar" style={{ ...rect, height: BAR }} data-focused={active === layout.focused}>
        <div role="tablist" className="hb-dock-tabs" aria-label={title(active)}>
          {tabs.map((id, i) => {
            const name = title(id)
            const dot = statusDot?.(id)
            const canClose = closable ? closable(id) : true
            const closeLabel = t('workbench.close', { label: name })
            return (
              <div key={id} className="hb-dock-tab" data-tab-index={group.tabs.indexOf(id)} data-active={id === active}>
                <button
                  role="tab" type="button" title={fullTitle?.(id) ?? name}
                  id={prefix + '-tab-' + id} aria-controls={prefix + '-view-' + id}
                  aria-selected={id === active} tabIndex={id === active ? 0 : -1}
                  onClick={e => { if (!skipClick.current || e.detail === 0) focus(id) }}
                  onDoubleClick={() => { if (groups.length > 1) toggle() }}
                  onPointerDown={e => {
                    if (e.button !== 0 || !e.isPrimary) return
                    skipClick.current = false
                    // Touch can swipe along a crowded tab strip. Only the grip
                    // starts a drag, while mouse dragging still uses the whole tab.
                    if (e.pointerType === 'touch' && !(e.target as HTMLElement).closest('.hb-dock-grip')) return
                    drag.current = { id, x: e.clientX, y: e.clientY, moving: false }
                    e.currentTarget.setPointerCapture(e.pointerId)
                  }}
                  onPointerMove={e => track(e, false)}
                  onPointerUp={e => track(e, true)}
                  onLostPointerCapture={resetDrag}
                  onKeyDown={e => {
                    if (e.key === 'Delete' && canClose) return onClose(id)
                    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                    e.preventDefault()
                    const next = (i + (e.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length
                    focus(tabs[next]!)
                    e.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
                  }}
                >
                  <span className="hb-dock-grip" aria-hidden="true" />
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
          <div className="hb-dock-bar__slot" ref={bindSlot(group.id)} />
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

  function separator({ split, rect, parent }: Divider) {
    const horizontal = split.axis === 'x'
    const adjust = (ratio: number) => onChange(resize(layout, split.id, ratio))
    return (
      <div
        key={split.id} role="separator" tabIndex={0} className="hb-dock-divider" style={rect}
        aria-label={t('layout.resize')} title={t('splitPane.resizeHint')}
        aria-orientation={horizontal ? 'vertical' : 'horizontal'}
        aria-valuemin={10} aria-valuemax={90} aria-valuenow={Math.round(split.ratio * 100)}
        onDoubleClick={() => adjust(0.5)}
        onPointerDown={e => {
          if (e.button !== 0) return
          e.preventDefault()
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={e => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId) || !surface.current) return
          const origin = surface.current.getBoundingClientRect()
          const delta = horizontal ? e.clientX - origin.left - parent.left : e.clientY - origin.top - parent.top
          adjust((delta - GAP / 2) / ((horizontal ? parent.width : parent.height) - GAP))
        }}
        onKeyDown={e => {
          const down = e.key === (horizontal ? 'ArrowRight' : 'ArrowDown')
          if (!down && e.key !== (horizontal ? 'ArrowLeft' : 'ArrowUp')) return
          e.preventDefault()
          adjust(split.ratio + (down ? 0.05 : -0.05))
        }}
      />
    )
  }

  // All bodies are direct siblings in stable order. A tree edit only changes their geometry.
  const panels = groups.flatMap(({ group, rect }) => group.tabs.map(id => ({ id, group, rect })))
  panels.sort((a, b) => a.id.localeCompare(b.id))
  return (
    <div className="hb-dock" ref={viewport}>
      <div className="hb-dock-space" ref={surface} style={{ width: bounds.width, height: bounds.height }}>
        {panels.map(({ id, group, rect }) => {
          const visible = group.active === id && (!layout.maximized || layout.maximized === group.id)
          return (
            <div
              key={id} id={prefix + '-view-' + id} role="tabpanel" aria-labelledby={prefix + '-tab-' + id}
              inert={!visible} className="hb-dock-panel"
              style={{ ...rect, top: rect.top + BAR, height: rect.height - BAR }}
              onFocusCapture={() => focus(id)} onPointerDownCapture={() => focus(id)}
            >
              <PanelHeaderSlotContext.Provider value={{ container: slotNodes[group.id] ?? null, active: visible }}>
                {renderPanel(id, visible, layout.focused === id)}
              </PanelHeaderSlotContext.Provider>
            </div>
          )
        })}
        {shown.map(header)}
        {dividers.map(separator)}
        {preview && <div className="hb-dock-target" style={preview} />}
      </div>
    </div>
  )
}
