import { RPC_METHOD, type LanStatus } from '@harbor/contracts'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Badge, Banner, Button, CopyButton, Field, Select, SmartphoneIcon, StatusIcon, useT
} from '../../design-system/index.js'
import { settings, type LanMethod } from '../../state-settings/index.js'

function LanAddress({ url }: { url: string }) {
  const t = useT()
  const [qr, setQr] = useState<typeof import('qrcode.react') | null>()
  useEffect(() => {
    // Keep the manual address usable even if the optional QR chunk fails to load.
    void import('qrcode.react').then(setQr, () => setQr(null))
  }, [])

  return (
    <section className="hb-lan-address">
      {qr && <qr.QRCodeSVG value={url} title={t('lan.qr')} size={156} marginSize={4} />}
      <div className="hb-lan-stack">
        <h3>{t('lan.open')}</h3>
        <div className="hb-lan-row">
          <code>{url}</code>
          <CopyButton text={url} />
        </div>
        <p>{t(qr === null ? 'lan.manual' : 'lan.scan')}</p>
        <p>{t('lan.stopHint')}</p>
      </div>
    </section>
  )
}

export function LanManager({ onOpen }: { onOpen?: () => void }) {
  const t = useT()
  const [status, setStatus] = useState<LanStatus>()
  const [scopes, setScopes] = useState<Record<string, string>>({})
  const [selectedHost, setSelectedHost] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const revision = useRef(0)
  const host = status?.hosts.includes(selectedHost) ? selectedHost : status?.hosts[0]
  const pending = status?.pending.length ?? 0

  const run = useCallback(async (method: LanMethod, params?: unknown) => {
    const version = ++revision.current
    const mutation = method !== RPC_METHOD.LAN_STATUS
    if (mutation) setBusy(true)
    setError('')
    const result = await settings.lan(method, params)
    if (mutation) setBusy(false)
    if (!result.ok) {
      if (mutation || version === revision.current) setError(result.error.message)
    } else if (version === revision.current) {
      setStatus(result.value)
    }
  }, [])

  useEffect(() => {
    const unsubscribe = settings.onLanChanged(() => void run(RPC_METHOD.LAN_STATUS))
    void run(RPC_METHOD.LAN_STATUS)
    return () => {
      revision.current++
      unsubscribe()
    }
  }, [run])

  if (onOpen) return (
      <Button
        size="sm"
        variant={pending ? 'primary' : 'ghost'}
        className="hb-topbar__icon-btn"
        aria-label={t('lan.title') + (status?.enabled ? ' · ' + t('lan.enabled') : '')}
        title={t('lan.title') + (status?.enabled ? ' · ' + t('lan.enabled') : '')}
        onClick={onOpen}
      >
        <StatusIcon tone={status?.enabled ? 'idle' : undefined} title={t('lan.enabled')}>
          <SmartphoneIcon size={15} aria-hidden />
        </StatusIcon>
        <span className="hb-lan-notice" aria-live="polite">
          {pending > 0 && <Badge variant="warning">{pending}</Badge>}
        </span>
      </Button>
  )
  return (
    <section className="hb-pref-form hb-lan-manager">
        <Banner variant="warning">{t('lan.risk')}</Banner>
        <p>{t('lan.restore')}</p>
        {status?.restoreError && <Banner variant="warning" action={<Button onClick={()=>void run(RPC_METHOD.LAN_DISABLE)}>{t('lan.forget')}</Button>}>{status.restoreError}</Banner>}
        {error && <Banner variant="danger">{error}</Banner>}
        {!status && !error && <p role="status">{t('common.refreshing')}</p>}
        {status && !status.enabled && (
          <Field label={t('lan.host')} htmlFor="hb-lan-host" hint={t('lan.hostHint')}>
            <Select id="hb-lan-host" value={host ?? ''} onValueChange={setSelectedHost}
              options={status.hosts.map(value => ({ value, label: value }))}
              disabled={!host || busy} placeholder={t('lan.noHost')} monospace />
          </Field>
        )}
        {pending > 0 && (
          <section className="hb-lan-stack" aria-live="polite">
            <h3>{t('lan.pending', { count: pending })}</h3>
            <p>{t('lan.confirm')}</p>
            {status?.pending.map(request => (
              <article key={request.requestId} className="hb-lan-card">
                <div className="hb-lan-row">
                  <strong><bdi>{request.name}</bdi></strong>
                  <code>{request.ip}</code>
                </div>
                <small><bdi>{request.userAgent}</bdi></small>
                <Field label={t('lan.scope')} htmlFor={'scope-' + request.requestId}
                  hint={scopes[request.requestId] !== 'local' ? t('lan.fullHint') : undefined}>
                  <Select id={'scope-' + request.requestId}
                    options={[{value:'full', label:t('lan.full')}, {value:'local', label:t('lan.single')}]}
                    disabled={busy} value={scopes[request.requestId] ?? 'full'}
                    onValueChange={value => setScopes(prev => ({...prev, [request.requestId]: value}))} />
                </Field>
                <div className="hb-lan-row">
                  <strong className="hb-lan-code">{request.code}</strong>
                  <small>{t('lan.expires', { time: new Date(request.expiresAtMs).toLocaleTimeString() })}</small>
                  <Button disabled={busy} onClick={() => void run(RPC_METHOD.LAN_DECIDE, {
                    requestId: request.requestId, allow: false
                  })}>{t('lan.deny')}</Button>
                  <Button variant="primary" disabled={busy} onClick={() => void run(RPC_METHOD.LAN_DECIDE, {
                    requestId: request.requestId, allow: true, multiHost: scopes[request.requestId] !== 'local'
                  })}>{t('lan.allow')}</Button>
                </div>
              </article>
            ))}
          </section>
        )}
        {status?.enabled && (
          <>
            <section className="hb-lan-stack">
              <h3>{t('lan.trust')}</h3>
              <p>{t(status.certificatePath ? 'lan.install' : 'lan.custom')}</p>
              {status.certificatePath && (
                <div className="hb-lan-row">
                  <code>{status.certificatePath}</code>
                  <CopyButton text={status.certificatePath} />
                </div>
              )}
              {status.fingerprint && <code>SHA-256 · {status.fingerprint}</code>}
            </section>
            {status.url && <LanAddress url={status.url} />}
          </>
        )}
        {status && (
          <section className="hb-lan-stack">
            <h3>{t('lan.devices', { count: status.devices.length })}</h3>
            {status.devices.length > 0 && <p>{t('lan.scopeHint')}</p>}
            {status.devices.map(device => (
              <article key={device.deviceId} className="hb-lan-card hb-lan-row">
                <div className="hb-lan-stack">
                  <strong><bdi>{device.name}</bdi> · <code>{device.ip}</code></strong>
                  <small>{t(device.multiHost ? 'lan.multi' : 'lan.single')}</small>
                  <small>{t('lan.approved', { time: new Date(device.approvedAtMs).toLocaleString() })}</small>
                  <small>{t('lan.expires', { time: new Date(device.expiresAtMs).toLocaleString() })}</small>
                </div>
                <Button disabled={busy}
                  onClick={()=>void run(RPC_METHOD.LAN_MULTI_HOST,{deviceId:device.deviceId, enabled:!device.multiHost})}>
                  {t(device.multiHost ? 'lan.restrict' : 'lan.expand')}
                </Button>
                <Button variant="danger" disabled={busy}
                  onClick={() => void run(RPC_METHOD.LAN_REVOKE, { deviceId: device.deviceId })}>
                  {t('lan.revoke')}
                </Button>
              </article>
            ))}
          </section>
        )}
      <div className="hb-pref-actions">
            <Button variant="ghost" disabled={busy} onClick={() => void run(RPC_METHOD.LAN_STATUS)}>
              {t('common.refresh')}
            </Button>
            {status && (status.enabled ? (
              <Button variant="danger" disabled={busy} onClick={() => void run(RPC_METHOD.LAN_DISABLE)}>
                {t('lan.disable')}
              </Button>
            ) : (
              <Button variant="primary" disabled={busy || !host} onClick={() => void run(RPC_METHOD.LAN_ENABLE, { host })}>
                {t('lan.enable')}
              </Button>
            ))}
      </div>
    </section>
  )
}
