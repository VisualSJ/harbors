import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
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

  return (
    <div className={classes}>
      <TreeDisclosure open={isOpen} disabled={disabled} onOpenChange={handleOpenChange}
        triggerClassName={`hb-disclosure__trigger${isOpen ? ' hb-disclosure__trigger--open' : ''}`}
        header={trigger => action ? <div className="hb-disclosure__header">{trigger}{action}</div> : trigger}
        summary={<>
          <span className="hb-disclosure__summary">{summary}</span>
          {trailing !== undefined && <span className="hb-disclosure__trailing">{trailing}</span>}
        </>}
        bodyClassName="hb-disclosure__body"
      >
        {children}
      </TreeDisclosure>
    </div>
  )
}

interface TreeDisclosureProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  disabled?: boolean
  label?: string
  groupLabel?: string
  triggerClassName?: string
  bodyClassName?: string
  header?: (trigger: ReactNode) => ReactNode
  summary?: ReactNode
  children: ReactNode | (() => ReactNode)
}

// The caller owns navigation and expansion state. The shared control only
// toggles the branch, even when the header also contains links or actions.
export function TreeDisclosure({
  open, onOpenChange, disabled, label, groupLabel, triggerClassName, bodyClassName,
  header, summary, children
}: TreeDisclosureProps) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const [mounted, setMounted] = useState(open)

  useLayoutEffect(() => {
    if (open) {
      setMounted(true)
      return
    }
    // Keep the outgoing list inert until its own transitions finish. Reduced
    // motion and environments without animations unmount it immediately.
    const animations = panel.current?.getAnimations?.() ?? []
    if (!animations.length) {
      setMounted(false)
      return
    }
    let cancelled = false
    void Promise.allSettled(animations.map(a => a.finished)).then(() => {
      if (!cancelled) setMounted(false)
    })
    return () => { cancelled = true }
  }, [open])

  const trigger = (
    <v-button type="button" className={triggerClassName} disabled={disabled}
      aria-label={label} aria-controls={id} aria-expanded={String(open)} onClick={() => onOpenChange(!open)}>
      <ChevronRightIcon size={13} strokeWidth={1.8} aria-hidden="true"
        className={`hb-disclosure__chevron${open ? ' hb-disclosure__chevron--open' : ''}`} />
      {summary}
    </v-button>
  )
  return <>
    {header ? header(trigger) : trigger}
    <div ref={panel} id={id} className="hb-disclosure__panel" data-open={open} inert={!open}
      role={groupLabel ? 'group' : undefined} aria-label={groupLabel}>
      <div className="hb-disclosure__clip">
        {(open || mounted) && <div className={bodyClassName}>
          {typeof children === 'function' ? children() : children}
        </div>}
      </div>
    </div>
  </>
}
