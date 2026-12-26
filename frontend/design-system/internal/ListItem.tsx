import type { ReactNode } from 'react'

export interface ListItemProps {
  className?: string
  icon?: ReactNode
  title: string
  status?: ReactNode
  summary?: string
  actions?: ReactNode
  onOpen?: () => void
  disabled?: boolean
  buttonData?: Record<`data-${string}`, string>
}

/** Keep trailing actions outside the primary keyboard target. */
export function ListItem({
  className = '', icon, title, status, summary, actions, onOpen, disabled, buttonData, ...attributes
}: ListItemProps) {
  const content = (
    <span className="hb-list-item__content">
      {icon && <span className="hb-list-item__icon">{icon}</span>}
      <span className="hb-list-item__title" title={title}>{title}</span>
      {status && <span className="hb-list-item__status">{status}</span>}
      {summary && <span className="hb-list-item__summary" title={summary}>{summary}</span>}
    </span>
  )

  return (
    <li {...attributes} className={`hb-list-item ${className}`.trim()}>
      {onOpen ? (
        <v-button {...buttonData} type="button" className="hb-list-item__main"
          disabled={disabled} onClick={() => { if (!disabled) onOpen() }}>
          {content}
        </v-button>
      ) : (
        <div className="hb-list-item__main">{content}</div>
      )}
      {actions && <div className="hb-list-item__actions">{actions}</div>}
    </li>
  )
}
