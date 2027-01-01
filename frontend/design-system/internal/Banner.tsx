import { useState } from 'react'
import { useT } from './i18n.js'
import type { HTMLAttributes, ReactNode } from 'react'

export type BannerVariant = 'info' | 'warning' | 'danger' | 'success'
export type BannerLayout = 'card' | 'strip'

export interface BannerProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  readonly variant?: BannerVariant
  readonly layout?: BannerLayout
  readonly title?: ReactNode
  readonly action?: ReactNode
  readonly children: ReactNode
}

export function getBannerRole(variant: BannerVariant): 'alert' | 'status' {
  return variant === 'danger' || variant === 'warning' ? 'alert' : 'status'
}

function BannerIcon({ variant }: { readonly variant: BannerVariant }) {
  switch (variant) {
    case 'success':
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6" />
          <path d="m5.5 8.2 1.7 1.7 3.3-3.5" />
        </svg>
      )
    case 'warning':
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M8 2.3 14.1 13H1.9L8 2.3Z" />
          <path d="M8 6.3v3" />
          <circle cx="8" cy="11.1" r="0.55" fill="currentColor" stroke="none" />
        </svg>
      )
    case 'danger':
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6" />
          <path d="m5.8 5.8 4.4 4.4M10.2 5.8l-4.4 4.4" />
        </svg>
      )
    case 'info':
    default:
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6" />
          <path d="M8 7.2v3.6" />
          <circle cx="8" cy="5.1" r="0.55" fill="currentColor" stroke="none" />
        </svg>
      )
  }
}

export function Banner({
  variant = 'info',
  layout = 'card',
  title,
  action,
  role,
  className = '',
  children,
  ...rest
}: BannerProps) {
  const classes = [
    'hb-banner',
    `hb-banner--${variant}`,
    `hb-banner--${layout}`,
    className
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div role={role ?? getBannerRole(variant)} className={classes} {...rest}>
      <span className="hb-banner__icon">
        <BannerIcon variant={variant} />
      </span>
      <div className="hb-banner__content">
        {title !== undefined ? <v-text weight="medium" className="hb-banner__title">{title}</v-text> : null}
        <div className="hb-banner__body">{children}</div>
      </div>
      {action !== undefined ? <div className="hb-banner__action">{action}</div> : null}
    </div>
  )
}

export function RetryNotice({ retry, quota }: { retry: () => void; quota?: boolean }) {
  const [compact, setCompact] = useState(false)
  const t = useT()
  return (
    <Banner role="status" layout="strip" variant="warning" data-testid="retry-paused" action={
      <>
        <v-button data-retry="" className="hb-btn hb-btn--secondary hb-btn--sm" onClick={retry}>
          {t('conn.reconnect')}
        </v-button>
        {!compact && <v-button data-later="" className="hb-btn hb-btn--ghost hb-btn--sm" onClick={() => setCompact(true)}>
          {t('conn.later')}
        </v-button>}
      </>
    }>
      {quota ? t(compact ? 'conn.relayQuotaShort' : 'conn.relayQuota') : t(compact ? 'conn.pausedShort' : 'conn.paused')}
    </Banner>
  )
}
