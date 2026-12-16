import type { HTMLAttributes, ReactNode } from 'react'

export type BadgeVariant = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger'

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  readonly variant?: BadgeVariant
  readonly children: ReactNode
}

export function Badge({
  variant = 'neutral',
  className = '',
  children,
  ...rest
}: BadgeProps) {
  const classes = `hb-badge hb-badge--${variant}${className ? ` ${className}` : ''}`
  return (
    <span className={classes} {...rest}>
      {children}
    </span>
  )
}

export function HostLabel({ name, title = name }: { name: string; title?: string }) {
  return <small className="hb-node-label" title={title}>{name}</small>
}
