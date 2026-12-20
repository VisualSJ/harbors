import { useEffect, useState } from 'react'
import type { DaemonAutostartResult } from '@harbor/contracts'
import { Badge, Banner, Button, useT } from '../../design-system/index.js'
import { settings, type ConnectionSnapshot } from '../../state-settings/index.js'

export function ConnectionPage({ conn, remote = false }: { conn: ConnectionSnapshot; remote?: boolean }) {
  const t = useT()
  const connected = conn.state === 'connected'
  const busy =
    conn.state === 'connecting' ||
    conn.state === 'authenticating' ||
    conn.state === 'reconnecting'
  const connBadgeVariant: 'success' | 'warning' | 'danger' | 'neutral' =
    connected
      ? 'success'
      : conn.state === 'error' || conn.state === 'revoked' || conn.state === 'auth_failed'
        ? 'danger'
        : conn.state === 'unknown'
          ? 'neutral'
          : 'warning'
  const connBadgeLabel =
    connected
      ? t('conn.connected')
      : conn.state === 'reconnecting'
        ? t('conn.reconnecting')
        : busy
          ? t('conn.connecting')
          : conn.state === 'host_offline'
            ? t('conn.hostOffline')
            : conn.state === 'revoked'
              ? t('conn.revoked')
              : conn.state === 'auth_failed'
                ? t('conn.authFailed')
                : conn.state === 'error'
                  ? t('conn.error')
                  : conn.state === 'unknown'
                    ? t('conn.unknown')
                    : t('conn.disconnected')
  const connHintKey =
    conn.state === 'revoked'
      ? 'conn.revokedHint'
      : conn.state === 'host_offline'
        ? 'conn.hostOfflineHint'
        : conn.state === 'auth_failed'
          ? 'conn.authFailedHint'
          : conn.state === 'unknown'
            ? 'conn.unknownHint'
            : conn.needsLaunch
              ? 'conn.launch'
              : 'conn.retrying'
  const [autostart, setAutostart] = useState<DaemonAutostartResult | null>(null)
  const [autostartBusy, setAutostartBusy] = useState(false)
  const [autostartError, setAutostartError] = useState('')

  useEffect(() => {
    if (!connected) {
      setAutostart(null)
      return
    }
    let cancelled = false
    void settings.autostart('status').then((res) => {
      if (cancelled) return
      if (res.ok) {
        setAutostart(res.value)
        setAutostartError('')
      } else {
        setAutostartError(res.error.message)
      }
    })
    return () => {
      cancelled = true
    }
  }, [connected])

  async function toggleAutostart() {
    if (!autostart?.supported || remote || autostartBusy) return
    setAutostartBusy(true)
    setAutostartError('')
    const res = await settings.autostart(autostart.enabled ? 'disable' : 'enable')
    if (res.ok) setAutostart(res.value)
    else setAutostartError(res.error.message)
    setAutostartBusy(false)
  }

  return (
    <section className="hb-pref-form">
      <div className="hb-lan-row">
        <strong>{t('conn.local')}</strong>
        <Badge variant={connBadgeVariant} data-testid="connection-state-badge">
          {connBadgeLabel}
        </Badge>
        {!connected && !busy && conn.state !== 'revoked' && (
          <Button size="sm" onClick={() => void settings.connect()}>{t('conn.reconnect')}</Button>
        )}
      </div>
      {!connected && !busy && (
        conn.versionMismatch ? (
          <Banner variant="danger" data-testid="connection-version-mismatch-banner">
            {t('conn.versionMismatch')}
            {conn.error && (
              <>
                {' '}
                <small>{t('conn.versionMismatchDetail', { detail: conn.error })}</small>
              </>
            )}
          </Banner>
        ) : (
          <Banner variant={connBadgeVariant === 'danger' ? 'danger' : 'warning'}>
            {t(connHintKey)}
          </Banner>
        )
      )}
      {connected && (
        <div className="hb-lan-card hb-lan-row" data-autostart-card="true">
          <div className="hb-lan-stack">
            <strong>{t('conn.autostart.label')}</strong>
            <small>
              {autostart && !autostart.supported
                ? t('conn.autostart.unsupported')
                : remote
                  ? t('conn.autostart.remoteHint')
                  : t('conn.autostart.hint')}
            </small>
            {autostart?.servicePath && <small><code>{autostart.servicePath}</code></small>}
          </div>
          {autostart && (
            <Badge
              variant={
                autostart.state === 'error'
                  ? 'danger'
                  : autostart.state === 'unknown'
                    ? 'neutral'
                    : autostart.enabled
                      ? 'success'
                      : 'neutral'
              }
              data-testid="autostart-state-badge"
            >
              {autostart.state === 'error'
                ? t('conn.autostart.error')
                : autostart.state === 'unknown'
                  ? t('conn.autostart.unknown')
                  : t(autostart.enabled ? 'conn.autostart.enabled' : 'conn.autostart.disabled')}
            </Badge>
          )}
          {!remote && autostart?.supported && (
            <Button
              size="sm"
              variant={autostart.enabled ? 'secondary' : 'primary'}
              disabled={autostartBusy}
              onClick={() => void toggleAutostart()}
            >
              {t(autostart.enabled ? 'conn.autostart.disable' : 'conn.autostart.enable')}
            </Button>
          )}
        </div>
      )}
      {autostartError && <Banner variant="danger">{autostartError}</Banner>}
      {(autostart?.lastError || autostart?.reason) && autostart.supported && (
        <Banner variant={autostart.state === 'error' ? 'danger' : 'warning'}>
          {autostart.lastError || autostart.reason}
        </Banner>
      )}
    </section>
  )
}
