import type { ReactNode } from 'react'

export type StatusDotTone = 'idle' | 'running' | 'warning' | 'waiting' | 'error' | 'muted'

export interface StatusDotProps {
  readonly tone: StatusDotTone
  readonly pulse?: boolean
  readonly title?: string
  readonly className?: string
}

export function StatusDot({ tone, pulse = false, title, className = '' }: StatusDotProps) {
  const classes = [
    'hb-status-dot',
    `hb-status-dot--${tone}`,
    pulse ? 'hb-status-dot--pulse' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')

  return <span className={classes} title={title} aria-label={title} />
}

export interface StatusIconProps {
  readonly children: ReactNode
  readonly tone?: StatusDotTone
  readonly pulse?: boolean
  readonly title?: string
  readonly tintIcon?: boolean
  readonly className?: string
}

export function StatusIcon({
  children,
  tone,
  pulse,
  title,
  tintIcon = true,
  className = ''
}: StatusIconProps) {
  const classes = ['hb-status-icon', className].filter(Boolean).join(' ')
  return (
    <span
      className={classes}
      data-tone={tone}
      data-tint={tintIcon ? 'true' : undefined}
    >
      {children}
      {tone && <StatusDot tone={tone} pulse={pulse} title={title} />}
    </span>
  )
}
