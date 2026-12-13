import type { ReactNode } from 'react'

export interface EmptyStateProps {
  readonly icon?: ReactNode
  readonly title: ReactNode
  readonly description?: ReactNode
  readonly actions?: ReactNode
  readonly compact?: boolean
  readonly className?: string
}

export function EmptyState({
  icon,
  title,
  description,
  actions,
  compact = false,
  className = ''
}: EmptyStateProps) {
  const classes = [
    'hb-empty-state',
    compact ? 'hb-empty-state--compact' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className={classes}>
      {icon !== undefined ? (
        <div className="hb-empty-state__icon" aria-hidden="true">
          {icon}
        </div>
      ) : null}
      <h2 className="hb-empty-state__title">{title}</h2>
      {description !== undefined ? (
        <p className="hb-empty-state__desc">{description}</p>
      ) : null}
      {actions !== undefined ? (
        <div className="hb-empty-state__actions">{actions}</div>
      ) : null}
    </div>
  )
}
