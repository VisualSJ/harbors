import { useEffect, useState } from 'react'
import { Badge, Banner, CopyButton, useT } from '../../design-system/index.js'
import { formatInviteCountdown, useInviteCountdown, useRefreshAndCopy } from './invite-countdown.js'

export function PairQrCard({
  node,
  url,
  expiresAtMs,
  serverTimeMs,
  title,
  warning,
  busy,
  onRefresh
}: {
  readonly node?: boolean
  readonly url: string
  readonly expiresAtMs?: number
  readonly serverTimeMs?: number
  readonly title?: string
  readonly warning?: string
  readonly busy?: boolean
  readonly onRefresh?: () => Promise<string | undefined>
}) {
  const t = useT()
  const [qr, setQr] = useState<typeof import('qrcode.react') | null>()
  const { remainingMs, expired, expiringSoon } = useInviteCountdown(url, expiresAtMs, serverTimeMs)
  const { state: refreshCopyState, refreshAndCopy } = useRefreshAndCopy(onRefresh)

  useEffect(() => {
    void import('qrcode.react').then(setQr, () => setQr(null))
  }, [])

  return (
    <section
      className={`hb-lan-address${expired ? ' hb-lan-address--expired' : ''}`}
      data-expired={expired ? 'true' : 'false'}
    >
      {qr && (
        <div className={expired ? 'hb-lan-qr--expired' : undefined} aria-hidden={expired || undefined}>
          <qr.QRCodeSVG value={url} title={t('lan.qr')} size={148} marginSize={4} />
        </div>
      )}
      <div className="hb-lan-stack">
        <div className="hb-invite-meta">
          <strong>{title ?? t('lan.open')}</strong>
          {remainingMs !== undefined && (
            <Badge
              variant={expired ? 'danger' : expiringSoon ? 'warning' : 'neutral'}
              data-testid="invite-countdown"
            >
              {expired
                ? t('hub.inviteExpiredBadge')
                : expiringSoon
                  ? t('hub.inviteExpiringSoon', { time: formatInviteCountdown(remainingMs) })
                  : t('hub.inviteCountdown', { time: formatInviteCountdown(remainingMs) })}
            </Badge>
          )}
        </div>
        <div className={`hb-pref-card__code${expired ? ' hb-pref-card__code--expired' : ''}`}>
          <code>{url}</code>
          {expired ? (
            onRefresh ? (
              <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                size="sm"
                disabled={busy || refreshCopyState === 'working'}
                data-testid="invite-regenerate-btn"
                onClick={() => void onRefresh()}
              >
                {t('hub.inviteRegenerate')}
              </v-button>
            ) : (
              <CopyButton text={url} disabled={true} />
            )
          ) : expiringSoon && onRefresh ? (
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
              size="sm"
              disabled={busy || refreshCopyState === 'working'}
              data-testid="invite-refresh-copy-btn"
              onClick={() => void refreshAndCopy()}
            >
              {refreshCopyState === 'copied'
                ? t('hub.inviteCopyRefreshed')
                : refreshCopyState === 'failed'
                  ? t('common.copyFailed')
                  : t('hub.inviteRefreshAndCopy')}
            </v-button>
          ) : (
            <CopyButton text={url} />
          )}
        </div>
        {expired ? (
          <p className="hb-invite-expired-hint" role="status">
            {t('hub.inviteExpiredHint')}
          </p>
        ) : (
          <p>{t(node ? 'hub.nodeCopy' : qr === null ? 'lan.manual' : 'lan.scan')}</p>
        )}
        {warning && (
          <Banner variant="warning" data-testid="invite-pair-web-warning">
            {warning}
          </Banner>
        )}
        <small className="hb-invite-scope-hint">{t('hub.inviteOneTimeHint')}</small>
      </div>
    </section>
  )
}
