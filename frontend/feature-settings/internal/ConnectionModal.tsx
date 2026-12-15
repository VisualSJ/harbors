import { Badge, Banner, Button, useT } from '../../design-system/index.js'
import { settings, type ConnectionSnapshot } from '../../state-settings/index.js'
import { LanManager } from './LanManager.js'

export function ConnectionPage({ conn }: { conn: ConnectionSnapshot }) {
  const t = useT()
  const connected = conn.state === 'connected'
  const busy = conn.state === 'connecting' || conn.state === 'authenticating'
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
      {connected && conn.serverInfo?.canManageLan === true && (
        <>
          <h3>{t('lan.title')}</h3>
          <LanManager />
        </>
      )}
    </section>
  )
}
