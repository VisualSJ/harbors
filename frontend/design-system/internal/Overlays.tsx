import { DropdownMenu as RadixDropdownMenu, Popover as RadixPopover } from 'radix-ui'
import type { ReactNode } from 'react'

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
}

export function DropdownMenu({
  trigger,
  items,
  align = 'end',
  side = 'bottom'
}: DropdownMenuProps) {
  const hasIcons = items.some(item => item.icon)
  return (
    <RadixDropdownMenu.Root>
      <RadixDropdownMenu.Trigger asChild>{trigger}</RadixDropdownMenu.Trigger>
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
  readonly className?: string
  readonly children: ReactNode
}

export function Popover({
  trigger,
  open,
  onOpenChange,
  align = 'start',
  side = 'bottom',
  className = '',
  children
}: PopoverProps) {
  return (
    <RadixPopover.Root open={open} onOpenChange={onOpenChange}>
      <RadixPopover.Trigger asChild>{trigger}</RadixPopover.Trigger>
      <RadixPopover.Portal>
        <RadixPopover.Content
          className={`hb-popover__content${className ? ` ${className}` : ''}`}
          align={align}
          side={side}
          sideOffset={6}
          collisionPadding={10}
        >
          {children}
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  )
}
