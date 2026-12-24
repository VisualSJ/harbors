import { useState } from 'react'
import {
  Badge,
  Button,
  ConfirmDialog,
  Input,
  useI18n,
  useT
} from '../../design-system/index.js'
import {
  useSavedHubTargets,
  type HubStatusController,
  type StoredTargetBinding
} from '../../state-connection/index.js'
import { isValidExpiryDaysInput, parseExpiryDaysInput } from './connection-helpers.js'

export function PendingSasSection({
  controller
}: {
  readonly controller: HubStatusController
}) {
  const t = useT()
  const { status, busy, runManage } = controller
  const pending = status?.pending ?? []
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
                    <Input
                      type="number"
                      min={1}
                      max={3650}
                      className="hb-expiry-input"
                      aria-invalid={!expiryValid || undefined}
                      value={rawExpiry}
                      onChange={(event) =>
                        setExpiryDays((old) => ({ ...old, [req.requestId]: event.target.value }))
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
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy || !expiryValid}
                      data-testid="sas-approve-standard"
                      onClick={() =>
                        void runManage({
                          action: 'decidePairing',
                          requestId: req.requestId,
                          allow: true,
                          fullTrust: true,
                          ...(parsedExpiry !== undefined ? { expiresInDays: parsedExpiry } : {})
                        })
                      }
                    >
                      {t('hub.allowStandard')}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy}
                      onClick={() =>
                        void runManage({
                          action: 'decidePairing',
                          requestId: req.requestId,
                          allow: true,
                          fullTrust: true
                        })
                      }
                    >
                      {t('hub.allowNode')}
                    </Button>
                  )}
                  <Button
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
                  </Button>
                </div>
              </div>
              <p>{t('hub.fullTrustHint')}</p>
            </article>
          )
        })}
      </div>
    </section>
  )
}

export function AuthorizedBrowsersSection({
  controller
}: {
  readonly controller: HubStatusController
}) {
  const t = useT()
  const { status, busy, runManage } = controller
  const devices = status?.devices ?? []
  const [confirmTrust, setConfirmTrust] = useState<{ node: string; id: string; approved: number }>()
  const [confirmRevoke, setConfirmRevoke] = useState<{
    deviceId: string
    name: string
    hubName: string
  }>()
  const [expiryEdits, setExpiryEdits] = useState<Record<string, string>>({})
  const nowMs = status?.serverTimeMs ?? Date.now()

  return (
    <section className="hb-pref-section" data-testid="hub-authorized-browsers">
      <h4 className="hb-pref-section__title">{t('hub.browsersTitle')}</h4>
      {devices.length === 0 ? (
        <div className="hb-pref-empty">{t('hub.noBrowsers')}</div>
      ) : (
        <div className="hb-pref-section">
          {devices.map((device) => {
            const graceDays =
              device.graceExpiresAtMs !== undefined
                ? Math.max(0, Math.ceil((device.graceExpiresAtMs - nowMs) / 86_400_000))
                : undefined
            const effectiveMax = Math.min(
              device.expiresAtMs,
              device.graceExpiresAtMs ?? device.maxExpiresAtMs ?? Infinity
            )
            const remainingDays = Math.max(0, Math.ceil((effectiveMax - nowMs) / 86_400_000))
            const showExpiryWarn = graceDays === undefined && remainingDays <= 7
            const rawExpiry = expiryEdits[device.deviceId] ?? ''
            const expiryValid = isValidExpiryDaysInput(rawExpiry)
            const parsedExpiry = expiryValid ? parseExpiryDaysInput(rawExpiry) : undefined

            return (
              <article key={device.deviceId} className="hb-pref-card">
                <div className="hb-pref-card__header">
                  <div className="hb-pref-card__title-group">
                    <span className="hb-pref-card__title">
                      <bdi>{device.name}</bdi>
                    </span>
                    <Badge variant="neutral">{t('hub.viaRoute', { hub: device.hubName })}</Badge>
                    {graceDays !== undefined && (
                      <Badge variant="danger" data-testid="device-grace-badge">
                        {t('hub.graceBadge', { days: graceDays })}
                      </Badge>
                    )}
                    {showExpiryWarn && (
                      <Badge variant="warning" data-testid="device-expiry-warn-badge">
                        {t('hub.expirySoonBadge', { days: remainingDays })}
                      </Badge>
                    )}
                  </div>
                  <div className="hb-pref-card__actions">
                    <Button
                      size="sm"
                      variant="danger"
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
                    </Button>
                  </div>
                </div>
                {!device.fullTrust && status && (
                  <>
                    <p>{t('hub.legacyTrustHint')}</p>
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        setConfirmTrust({
                          node: status.nodeId,
                          id: device.deviceId,
                          approved: device.approvedAtMs
                        })
                      }
                    >
                      {t('nodes.confirmTrust')}
                    </Button>
                    {confirmTrust?.node === status.nodeId &&
                      confirmTrust.id === device.deviceId &&
                      confirmTrust.approved === device.approvedAtMs && (
                        <ConfirmDialog
                          title={t('nodes.confirmTrust')}
                          confirmLabel={t('nodes.confirmTrust')}
                          onClose={() => setConfirmTrust(undefined)}
                          onConfirm={() => {
                            setConfirmTrust(undefined)
                            void runManage({
                              action: 'confirmDeviceTrust',
                              deviceId: device.deviceId,
                              approvedAtMs: device.approvedAtMs,
                              fullTrust: true
                            })
                          }}
                        >
                          <p>
                            {status.name} · <bdi>{device.name}</bdi> · {device.hubName} ·{' '}
                            {device.deviceId.slice(0, 16)}
                          </p>
                          <p>{t('hub.fullTrustHint')}</p>
                        </ConfirmDialog>
                      )}
                  </>
                )}
                <div className="hb-lan-row">
                  <label className="hb-expiry-field">
                    <span>{t('hub.trustExpiryDays')}</span>
                    <Input
                      type="number"
                      min={1}
                      max={3650}
                      className="hb-expiry-input"
                      aria-invalid={!expiryValid || undefined}
                      value={rawExpiry}
                      onChange={(event) =>
                        setExpiryEdits((old) => ({
                          ...old,
                          [device.deviceId]: event.target.value
                        }))
                      }
                    />
                  </label>
                  <Button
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
                  </Button>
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
              </article>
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
          <Button size="sm" variant="secondary" onClick={onSwitchHost}>
            {t('hub.switchHost')}
          </Button>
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
                <Button size="sm" variant="primary" onClick={() => onSelectHost(target.nodeId)}>
                  {t('hub.connectHost')}
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => onForgetHost(target.nodeId)}>
                {t('hub.forgetHost')}
              </Button>
            </div>
          </article>
        )
      })}
    </section>
  )
}

export function DevicesSettingsTab({
  controller,
  close
}: {
  readonly controller: HubStatusController
  readonly close?: () => void
}) {
  const { hubRemote, targets, currentNodeId, selectHost, switchHost, forgetHost } =
    useSavedHubTargets()

  return (
    <div className="hb-pref-form">
      <PendingSasSection controller={controller} />
      <AuthorizedBrowsersSection controller={controller} />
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
