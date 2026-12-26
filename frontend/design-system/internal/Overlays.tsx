import { bindPopup } from '@itharbors/ui-primitives/behaviors/popup'
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { beginLayer, popupExitDuration } from './layer-motion.js'
import { anchor, Tooltip } from './Tooltip.js'

export interface DropdownMenuItemSpec {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly icon?: ReactNode
  readonly danger?: boolean
  readonly disabled?: boolean
  readonly onSelect: () => void
}

export interface DropdownMenuProps {
  readonly trigger: ReactNode
  readonly items: readonly DropdownMenuItemSpec[]
  readonly align?: 'start' | 'center' | 'end'
  readonly side?: 'top' | 'bottom'
  readonly tooltip?: ReactNode
  readonly tooltipSide?: 'top' | 'right' | 'bottom' | 'left'
}

export function DropdownMenu({
  trigger,
  items,
  align = 'end',
  side = 'bottom',
  tooltip,
  tooltipSide = 'top'
}: DropdownMenuProps) {
  const [open, setOpen] = useState(false)
  const hasIcons = items.some((item) => item.icon)
  return (
    <ActionSurface trigger={trigger} open={open} onOpenChange={setOpen}
      side={side} align={align} tooltip={tooltip} tooltipSide={tooltipSide} menu>
      {items.map(item => (
        <button key={item.id} role="menuitem" type="button" disabled={item.disabled}
          className={`hb-menu__item${item.danger ? ' hb-menu__item--danger' : ''}`}
          onClick={item.onSelect}>
          {hasIcons ? <span className="hb-menu__item-icon">{item.icon}</span> : null}
          <span className="hb-menu__item-body">
            <span className="hb-menu__item-label">{item.label}</span>
            {item.description && <span className="hb-menu__item-desc">{item.description}</span>}
          </span>
        </button>
      ))}
    </ActionSurface>
  )
}

export interface ActionSurfaceProps {
  readonly trigger: ReactNode
  readonly open: boolean
  readonly menu?: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly align?: 'start' | 'center' | 'end'
  readonly side?: 'top' | 'right' | 'bottom' | 'left'
  readonly sideOffset?: number
  readonly className?: string
  readonly tooltip?: ReactNode
  readonly tooltipSide?: 'top' | 'right' | 'bottom' | 'left'
  readonly children: ReactNode
}

export function ActionSurface({
  trigger,
  open,
  menu = false,
  onOpenChange,
  align = 'start',
  side = 'bottom',
  sideOffset = 6,
  className = '',
  tooltip,
  tooltipSide = 'top',
  children
}: ActionSurfaceProps) {
  const id = useId()
  const [present, setPresent] = useState(false)
  const popup = useRef<HTMLElementTagNameMap['v-popup']>(null)
  const binding = useRef<ReturnType<typeof bindPopup> | null>(null)
  const motion = useRef<ReturnType<typeof beginLayer> | null>(null)
  const latest = useRef(onOpenChange)
  latest.current = onOpenChange

  useLayoutEffect(() => {
    const node = popup.current!
    const handle = bindPopup(node, menu ? 'menu' : 'popover', {
      exitDuration: popupExitDuration(node),
      deferDismiss: menu,
      onOpenChange(next, reason) {
        if (reason !== 'api') latest.current(next)
      },
      onAfterClose() {
        motion.current = null
        setPresent(false)
      }
    })
    binding.current = handle
    return () => {
      if (node.open) motion.current?.exit()
      motion.current = null
      handle.dispose()
      binding.current = null
    }
  }, [menu])
  useLayoutEffect(() => {
    const node = popup.current!
    if (open) {
      setPresent(true)
      if (!node.open || node.hasAttribute('data-exiting')) binding.current?.open()
      // The behavior remembers ArrowUp/Down until React commits the options.
      binding.current?.refresh()
      node.reposition()
      const body = node.lastElementChild!
      motion.current = beginLayer(body, menu ? 'menu' : 'popover')
      return motion.current.observe(() => node.reposition())
    }
    if (node.open && !node.hasAttribute('data-exiting')) binding.current?.close()
  }, [open, menu])

  const surface = (
    <v-popup ref={popup} className="hb-float" distance={sideOffset}
      placement={align === 'center' || side === 'left' || side === 'right' ? side : side + '-' + align}>
      {anchor(trigger, { 'aria-haspopup': menu ? 'menu' : 'dialog', 'aria-controls': id })}
      <div id={id} role={open ? (menu ? 'menu' : 'dialog') : undefined}
        className={menu ? 'hb-menu__content' : 'hb-popover__content ' + className}>
        {(open || present) && children}
      </div>
    </v-popup>
  )
  return tooltip ? <Tooltip content={tooltip} side={tooltipSide} disabled={open}>{surface}</Tooltip> : surface
}
