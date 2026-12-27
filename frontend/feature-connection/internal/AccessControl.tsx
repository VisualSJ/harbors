import { Banner, useT } from '../../design-system/index.js'
import type { HubStatusController } from '../../state-connection/index.js'

export function AccessControl({ controller, kind }: {
  readonly controller: HubStatusController
  readonly kind: 'node' | 'device'
}) {
  const t = useT()
  const { status, busy, runManage } = controller
  if (!status?.accessEnabled) return null
  const enabled = status.accessEnabled[kind]
  const host = status.inviteHosts?.[kind]
  const interfaces = status.lanInterfaces ?? []
  const missing = host && !interfaces.some(i => i.address === host)
  const label = t(kind === 'node' ? 'hub.nodeIp' : 'hub.deviceIp')
  const base = status.lanUrls[0] ? new URL(status.lanUrls[0]) : undefined
  if (host && base && !missing) base.hostname = host
  const current = base?.hostname
  return (
    <article className="hb-pref-card" data-testid={'access-' + kind}>
      <div className="hb-pref-card__header">
        <strong>{t(kind === 'node' ? 'hub.enableMesh' : 'hub.allowDevice')}</strong>
        <v-button size="sm" className={'hb-btn hb-btn--sm hb-btn--' + (enabled ? 'secondary' : 'primary')}
          disabled={busy} onClick={() => void runManage({ action: 'setAccess', kind, enabled: !enabled })}>
          {t(enabled ? 'hub.stopAccess' : 'hub.startAccess')}
        </v-button>
      </div>
      <div className="hb-pref-card__header">
        <span>{label}</span>
        <v-select className="hb-select hb-select--default hb-select--mono" aria-label={label}
          disabled={busy} value={host ?? 'auto'}
          options={[
            { value: 'auto', label: t('hub.autoIp') + (!host && current ? ' · ' + current : '') },
            ...(missing ? [{ value: host, label: host, disabled: true }] : []),
            ...interfaces.map(i => ({ value: i.address, label: i.address + ' · ' + i.name }))
          ]}
          onchange={e => void runManage({ action: 'setInviteHost', kind, host: e.detail.value === 'auto' ? null : e.detail.value })}
        />
      </div>
      {enabled && base && !missing && <code>{base.origin}</code>}
      {missing && <Banner variant="warning">{t('hub.missingIp')}</Banner>}
      <p className="hb-pref-card__desc">{t('hub.ipHint')}</p>
    </article>
  )
}
