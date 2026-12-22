import { Collapsible as RadixCollapsible } from 'radix-ui'
import { useState, type ReactNode } from 'react'
import { ChevronRightIcon } from './Icons.js'

export type DisclosureVariant = 'quiet' | 'card'

export interface DisclosureProps {
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly onOpenChange?: (open: boolean) => void
  readonly summary: ReactNode
  readonly action?: ReactNode
  readonly trailing?: ReactNode
  readonly variant?: DisclosureVariant
  readonly disabled?: boolean
  readonly className?: string
  readonly children: ReactNode
}

export function Disclosure({
  open,
  defaultOpen = false,
  onOpenChange,
  summary,
  action,
  trailing,
  variant = 'quiet',
  disabled = false,
  className = '',
  children
}: DisclosureProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const isControlled = open !== undefined
  const isOpen = isControlled ? open : uncontrolledOpen

  const handleOpenChange = (next: boolean) => {
    if (!isControlled) {
      setUncontrolledOpen(next)
    }
    onOpenChange?.(next)
  }

  const classes = [
    'hb-disclosure',
    `hb-disclosure--${variant}`,
    isOpen ? 'hb-disclosure--open' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')

  const trigger = (
    <RadixCollapsible.Trigger
      className={`hb-disclosure__trigger${isOpen ? ' hb-disclosure__trigger--open' : ''}`}
    >
      <ChevronRightIcon
        size={13}
        strokeWidth={1.8}
        className={`hb-disclosure__chevron${isOpen ? ' hb-disclosure__chevron--open' : ''}`}
        aria-hidden="true"
      />
      <span className="hb-disclosure__summary">{summary}</span>
      {trailing !== undefined ? (
        <span className="hb-disclosure__trailing">{trailing}</span>
      ) : null}
    </RadixCollapsible.Trigger>
  )

  return (
    <RadixCollapsible.Root
      open={isOpen}
      onOpenChange={handleOpenChange}
      disabled={disabled}
      className={classes}
    >
      {action ? <div className="hb-disclosure__header">{trigger}{action}</div> : trigger}

      <RadixCollapsible.Content className="hb-disclosure__body">
        {children}
      </RadixCollapsible.Content>
    </RadixCollapsible.Root>
  )
}
