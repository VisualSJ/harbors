import { DropdownMenu as RadixDropdownMenu, Popover as RadixPopover } from 'radix-ui'
import { useState, type ReactNode } from 'react'
import { Tooltip } from './Tooltip.js'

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
  const triggerNode = <RadixDropdownMenu.Trigger asChild>{trigger}</RadixDropdownMenu.Trigger>
  return (
    <RadixDropdownMenu.Root open={open} onOpenChange={setOpen}>
      {tooltip ? (
        <Tooltip content={tooltip} side={tooltipSide} disabled={open}>
          {triggerNode}
        </Tooltip>
      ) : (
        triggerNode
      )}
      <RadixDropdownMenu.Portal>
        <RadixDropdownMenu.Content
          className="hb-menu__content"
          align={align}
          side={side}
          sideOffset={6}
          collisionPadding={10}
        >
          {items.map((item) => (
            <RadixDropdownMenu.Item
              key={item.id}
              disabled={item.disabled}
              className={`hb-menu__item${item.danger ? ' hb-menu__item--danger' : ''}`}
              onSelect={item.onSelect}
            >
              {hasIcons ? <span className="hb-menu__item-icon">{item.icon}</span> : null}
              <span className="hb-menu__item-body">
                <span className="hb-menu__item-label">{item.label}</span>
                {item.description ? (
                  <span className="hb-menu__item-desc">{item.description}</span>
                ) : null}
              </span>
            </RadixDropdownMenu.Item>
          ))}
        </RadixDropdownMenu.Content>
      </RadixDropdownMenu.Portal>
    </RadixDropdownMenu.Root>
  )
}

export interface PopoverProps {
  readonly trigger: ReactNode
  readonly open?: boolean
  readonly onOpenChange?: (open: boolean) => void
  readonly align?: 'start' | 'center' | 'end'
  readonly side?: 'top' | 'right' | 'bottom' | 'left'
  readonly sideOffset?: number
  readonly className?: string
  readonly tooltip?: ReactNode
  readonly tooltipSide?: 'top' | 'right' | 'bottom' | 'left'
  readonly children: ReactNode
}

export function Popover({
  trigger,
  open,
  onOpenChange,
  align = 'start',
  side = 'bottom',
  sideOffset = 6,
  className = '',
  tooltip,
  tooltipSide = 'top',
  children
}: PopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isControlled = open !== undefined
  const actualOpen = isControlled ? open : uncontrolledOpen
  const handleOpenChange = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  const triggerNode = <RadixPopover.Trigger asChild>{trigger}</RadixPopover.Trigger>
  return (
    <RadixPopover.Root open={actualOpen} onOpenChange={handleOpenChange}>
      {tooltip ? (
        <Tooltip content={tooltip} side={tooltipSide} disabled={actualOpen}>
          {triggerNode}
        </Tooltip>
      ) : (
        triggerNode
      )}
      <RadixPopover.Portal>
        <RadixPopover.Content
          className={`hb-popover__content${className ? ` ${className}` : ''}`}
          align={align}
          side={side}
          sideOffset={sideOffset}
          collisionPadding={12}
        >
          {children}
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  )
}
