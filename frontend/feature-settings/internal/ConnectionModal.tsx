import { useEffect, useState } from 'react'
import type { DaemonAutostartResult } from '@harbor/contracts'
import { Badge, Banner, Button, useT } from '../../design-system/index.js'
import { settings, type ConnectionSnapshot } from '../../state-settings/index.js'

export function ConnectionPage({ conn, remote = false }: { conn: ConnectionSnapshot; remote?: boolean }) {
  const t = useT()
  const connected = conn.state === 'connected'
  const busy = conn.state === 'connecting' || conn.state === 'authenticating'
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
        <Badge variant={connected ? 'success' : 'warning'}>
          {t(connected ? 'conn.connected' : busy ? 'conn.connecting' : 'conn.disconnected')}
        </Badge>
        {!connected && !busy && (
          <Button size="sm" onClick={() => void settings.connect()}>{t('conn.reconnect')}</Button>
        )}
      </div>
      {!connected && !busy && (
        <Banner variant="warning">{t(conn.needsLaunch ? 'conn.launch' : 'conn.retrying')}</Banner>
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
            <Badge variant={autostart.enabled ? 'success' : 'neutral'}>
              {t(autostart.enabled ? 'conn.autostart.enabled' : 'conn.autostart.disabled')}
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
      {autostart?.reason && autostart.supported && <Banner variant="warning">{autostart.reason}</Banner>}
    </section>
  )
}
