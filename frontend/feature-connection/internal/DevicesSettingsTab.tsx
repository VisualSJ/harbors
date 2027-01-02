import { useState } from 'react'
import {
  Badge,
  ConfirmDialog, ChevronRightIcon, GlobeIcon,
  useI18n,
  useT
} from '../../design-system/index.js'
import {
  getBrowserIdentityStorageInfo,
  useSavedHubTargets,
  type HubStatusController,
  type StoredTargetBinding
} from '../../state-connection/index.js'
import { isValidExpiryDaysInput, parseExpiryDaysInput } from './connection-helpers.js'

export function PendingSasSection({
  controller, kind
}: {
  readonly kind?: 'node' | 'device'
  readonly controller: HubStatusController
}) {
  const t = useT()
  const { status, busy, runManage } = controller
  const pending = status?.pending.filter(req => !kind || req.kind === kind) ?? []
  const [expiryDays, setExpiryDays] = useState<Record<string, string>>({})

  if (pending.length === 0) return null

  return (
    <section className="hb-pref-section" aria-live="polite" data-testid="hub-pending-sas">
      <h4 className="hb-pref-section__title hb-pref-section__title--warning">
        {t('hub.pendingTitle', { count: pending.length })}
      </h4>
      <p>{t('hub.pendingHint')}</p>
      <div className="hb-pref-section">
        {pending.map((req) => {
          const rawExpiry = expiryDays[req.requestId] ?? ''
          const expiryValid = isValidExpiryDaysInput(rawExpiry)
          const parsedExpiry = expiryValid ? parseExpiryDaysInput(rawExpiry) : undefined

          return (
            <article key={req.requestId} className="hb-pref-card hb-pref-card--warning">
              <div className="hb-pref-card__header">
                <div className="hb-pref-card__title-group">
                  <span className="hb-pref-card__title">{req.name}</span>
                  <Badge variant="warning">
                    {t(req.kind === 'device' ? 'hub.kindDevice' : 'hub.kindNode')}
                  </Badge>
                  <Badge variant="neutral">{t('hub.viaRoute', { hub: req.hubName })}</Badge>
                </div>
                <small>
                  {t('lan.expires', { time: new Date(req.expiresAtMs).toLocaleTimeString() })}
                </small>
              </div>
              {req.kind === 'device' && (
                <>
                  <label className="hb-expiry-field">
                    <span>{t('hub.trustExpiryDays')}</span>
                    <v-input className="hb-input hb-expiry-input" inputmode="numeric" enterkeyhint="done"
                      aria-label={t('hub.trustExpiryDays')}
                      invalid={!expiryValid} aria-invalid={!expiryValid ? 'true' : undefined}
                      value={rawExpiry}
                      oninput={({ detail: { value } }) =>
                        setExpiryDays((old) => ({ ...old, [req.requestId]: value }))
                      }
                    />
                  </label>
                  {!expiryValid && (
                    <p
                      className="hb-pref-validation-error"
                      role="alert"
                      data-testid="sas-expiry-error"
                    >
                      {t('hub.expiryDaysInvalid')}
                    </p>
                  )}
                </>
              )}
              <div className="hb-lan-row">
                <strong className="hb-lan-code" data-testid="sas-code">
                  {req.code}
                </strong>
                <div className="hb-pref-card__actions">
                  {req.kind === 'device' ? (
                    <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                      size="sm"
                      disabled={busy || !expiryValid}
                      data-testid="sas-approve-standard"
                      onClick={() =>
                        void runManage({
                          action: 'decidePairing',
                          requestId: req.requestId,
                          allow: true,
                          ...(parsedExpiry !== undefined ? { expiresInDays: parsedExpiry } : {})
                        })
                      }
                    >
                      {t('hub.allowStandard')}
                    </v-button>
                  ) : (
                    <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void runManage({
                          action: 'decidePairing',
                          requestId: req.requestId,
                          allow: true
                        })
                      }
                    >
                      {t('hub.allowNode')}
                    </v-button>
                  )}
                  <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void runManage({
                        action: 'decidePairing',
                        requestId: req.requestId,
                        allow: false
                      })
                    }
                  >
                    {t('lan.deny')}
                  </v-button>
                </div>
              </div>
              {req.kind === 'node' ? (
                <p>{t('nodes.fullTrustHint')} {t('plugins.taskDesc')}</p>
              ) : <p>{t('hub.fullTrustHint')}</p>}
            </article>
          )
        })}
      </div>
    </section>
  )
}

export function AuthorizedBrowsersSection({
  controller, compact
}: {
  readonly compact?: boolean
  readonly controller: HubStatusController
}) {
  const t = useT()
  const { status, busy, runManage } = controller
  const [expanded, setExpanded] = useState('')
  const currentDeviceId = getBrowserIdentityStorageInfo().deviceId
  const devices = status?.devices ?? []
  const [confirmRevoke, setConfirmRevoke] = useState<{
    deviceId: string
    name: string
    hubName: string
  }>()
  const [expiryEdits, setExpiryEdits] = useState<Record<string, string>>({})
  const nowMs = status?.serverTimeMs ?? Date.now()

  return (
    <section className="hb-pref-section" data-testid="hub-authorized-browsers">
      {!compact && <h4 className="hb-pref-section__title">{t('hub.browsersTitle')}</h4>}
      {devices.length === 0 ? (
        compact ? null : <div className="hb-pref-empty">{t('hub.noBrowsers')}</div>
      ) : (
        <div className="hb-pref-section">
          {devices.map((device) => {
            const remainingDays =
              device.expiresAtMs >= 8_640_000_000_000_000
                ? Infinity
                : Math.max(0, Math.ceil((device.expiresAtMs - nowMs) / 86_400_000))
            const showExpiryWarn = remainingDays <= 7
            const rawExpiry = expiryEdits[device.deviceId] ?? ''
            const expiryValid = isValidExpiryDaysInput(rawExpiry)
            const parsedExpiry = expiryValid ? parseExpiryDaysInput(rawExpiry) : undefined

            return (
              <div key={device.deviceId}>
                {compact && <v-button className="hb-node-device" aria-expanded={expanded === device.deviceId}
                  onClick={() => setExpanded(expanded === device.deviceId ? '' : device.deviceId)}>
                  <GlobeIcon size={20}/>
                  <span className="hb-node-info"><strong><bdi>{device.name}</bdi></strong>
                    {device.deviceId === currentDeviceId ? t('hub.currentBrowser') : t('hub.viaRoute', {hub:device.hubName})}
                  </span>
                  <Badge variant={showExpiryWarn ? 'warning' : 'neutral'}>
                    {remainingDays === Infinity ? t('hub.noExpiry') : t(showExpiryWarn ? 'hub.expirySoonBadge' : 'hub.daysLeft', {days:remainingDays})}
                  </Badge><ChevronRightIcon size={16}/>
                </v-button>}
                {(!compact || expanded === device.deviceId) && <article className="hb-pref-card">
                <div className="hb-pref-card__header">
                  <div className="hb-pref-card__title-group">
                    <span className="hb-pref-card__title">
                      <bdi>{device.name}</bdi>
                    </span>
                    <Badge variant="neutral">{t('hub.viaRoute', { hub: device.hubName })}</Badge>
                    {device.deviceId === currentDeviceId && (
                      <Badge variant="neutral">{t('hub.currentBrowser')}</Badge>
                    )}
                    {showExpiryWarn && (
                      <Badge variant="warning" data-testid="device-expiry-warn-badge">
                        {t('hub.expirySoonBadge', { days: remainingDays })}
                      </Badge>
                    )}
                  </div>
                  <div className="hb-pref-card__actions">
                    <v-button className="hb-btn hb-btn--danger hb-btn--sm"
                      size="sm"
                      disabled={busy}
                      data-testid={`revoke-browser-${device.deviceId}`}
                      onClick={() =>
                        setConfirmRevoke({
                          deviceId: device.deviceId,
                          name: device.name,
                          hubName: device.hubName
                        })
                      }
                    >
                      {t('hub.revokeBrowser')}
                    </v-button>
                  </div>
                </div>
                <div className="hb-lan-row">
                  <label className="hb-expiry-field">
                    <span>{t('hub.trustExpiryDays')}</span>
                    <v-input className="hb-input hb-expiry-input" inputmode="numeric" enterkeyhint="done"
                      aria-label={t('hub.trustExpiryDays')}
                      invalid={!expiryValid} aria-invalid={!expiryValid ? 'true' : undefined}
                      value={rawExpiry}
                      oninput={({ detail: { value } }) =>
                        setExpiryEdits((old) => ({
                          ...old,
                          [device.deviceId]: value
                        }))
                      }
                    />
                  </label>
                  <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                    size="sm"
                    disabled={busy || !expiryValid}
                    onClick={() =>
                      void runManage({
                        action: 'setDeviceExpiry',
                        deviceId: device.deviceId,
                        ...(parsedExpiry !== undefined ? { expiresInDays: parsedExpiry } : {})
                      })
                    }
                  >
                    {t('hub.applyExpiry')}
                  </v-button>
                </div>
                {!expiryValid && (
                  <p
                    className="hb-pref-validation-error"
                    role="alert"
                    data-testid="device-expiry-error"
                  >
                    {t('hub.expiryDaysInvalid')}
                  </p>
                )}
                <small className="hb-pref-card__meta">
                  ID: {device.deviceId.slice(0, 16)} ·{' '}
                  {device.expiresAtMs >= 8_640_000_000_000_000
                    ? t('hub.noExpiry')
                    : t('lan.approved', {
                        approved: new Date(device.approvedAtMs).toLocaleDateString(),
                        expires: new Date(device.expiresAtMs).toLocaleDateString()
                      })}
                </small>
                {device.lastSeenAtMs != null && device.lastSeenAtMs > 0 && (
                  <small className="hb-pref-card__meta">
                    {t('hub.lastSeen', { time: new Date(device.lastSeenAtMs).toLocaleString() })}
                  </small>
                )}
              </article>}
              </div>
            )
          })}
        </div>
      )}

      {confirmRevoke && (
        <ConfirmDialog
          title={t('hub.confirmRevokeTitle')}
          confirmLabel={t('hub.revokeBrowser')}
          onClose={() => setConfirmRevoke(undefined)}
          onConfirm={() => {
            const target = confirmRevoke
            setConfirmRevoke(undefined)
            void runManage({
              action: 'revokeDevice',
              deviceId: target.deviceId
            })
          }}
        >
          <p className="hb-confirm-copy">
            {t('hub.confirmRevokeDesc', {
              name: confirmRevoke.name,
              hub: confirmRevoke.hubName
            })}
          </p>
        </ConfirmDialog>
      )}
    </section>
  )
}

export function BrowserSavedHostsSection({
  targets,
  currentNodeId,
  onSelectHost,
  onSwitchHost,
  onForgetHost
}: {
  readonly targets: readonly StoredTargetBinding[]
  readonly currentNodeId: string | null
  readonly onSelectHost: (nodeId: string) => void
  readonly onSwitchHost: () => void
  readonly onForgetHost: (nodeId: string) => void
}) {
  const { t } = useI18n()
  if (targets.length === 0) return null

  return (
    <section className="hb-pref-section" data-testid="browser-saved-hosts">
      <div className="hb-lan-row">
        <strong>{t('hub.savedHostsTitle')}</strong>
        {targets.length >= 2 && (
          <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={onSwitchHost}>
            {t('hub.switchHost')}
          </v-button>
        )}
      </div>
      {targets.map((target) => {
        const shortId = target.nodeId.slice(0, 12)
        const label = target.name || shortId
        const isCurrent = target.nodeId === currentNodeId
        return (
          <article key={target.nodeId} className="hb-lan-card hb-lan-row">
            <div className="hb-lan-stack">
              <div className="hb-pair__host-title">
                <strong>
                  <bdi>{label}</bdi>
                </strong>
                {target.name && <code>{shortId}</code>}
                {isCurrent && <Badge variant="success">{t('hub.currentHostBadge')}</Badge>}
              </div>
              <small>
                {t('hub.lastConnected', {
                  time: new Date(target.lastConnectedAtMs ?? target.pairedAtMs).toLocaleString()
                })}
              </small>
            </div>
            <div className="hb-pair__host-actions">
              {!isCurrent && (
                <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" onClick={() => onSelectHost(target.nodeId)}>
                  {t('hub.connectHost')}
                </v-button>
              )}
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => onForgetHost(target.nodeId)}>
                {t('hub.forgetHost')}
              </v-button>
            </div>
          </article>
        )
      })}
    </section>
  )
}

export function DevicesSettingsTab({
  hidePending, controller, compact,
  close
}: {
  readonly controller: HubStatusController
  readonly compact?: boolean
  readonly hidePending?: boolean
  readonly close?: () => void
}) {
  const { hubRemote, targets, currentNodeId, selectHost, switchHost, forgetHost } =
    useSavedHubTargets()

  return (
    <div className="hb-pref-form">
      {!hidePending && <PendingSasSection controller={controller} />}
      <AuthorizedBrowsersSection controller={controller} compact={compact} />
      {hubRemote && targets.length > 0 && (
        <BrowserSavedHostsSection
          targets={targets}
          currentNodeId={currentNodeId}
          onSelectHost={(nodeId) => {
            close?.()
            selectHost(nodeId)
          }}
          onSwitchHost={() => {
            close?.()
            switchHost()
          }}
          onForgetHost={(nodeId) => {
            if (nodeId === currentNodeId) close?.()
            forgetHost(nodeId)
          }}
        />
      )}
    </div>
  )
}
