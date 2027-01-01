import type { HubStatus } from '@harbor/contracts'
import { useContext, useState, type ReactNode } from 'react'
import {
  Banner,
  StatusDot,
  ChevronRightIcon,
  CopyButton,
  WifiIcon,
  CloudIcon,
  ServerIcon,
  useT
} from '../../design-system/index.js'
import { RemotePausedContext, useConnectionRuntime, type HubStatusController } from '../../state-connection/index.js'
import { connectionTone, describeHubLinkState } from './connection-helpers.js'

export type AccessKind = 'node' | 'device'

export function lanChoices(status: HubStatus) {
  const candidates = status.lanCandidates ?? []
  return candidates.filter(
    (i) => i.address !== '127.0.0.1' || candidates.length === 1 || status.lanBindHosts?.includes(i.address)
  )
}

function LanScope({ hub, controller }: { hub: HubStatus; controller: HubStatusController }) {
  const t = useT()
  const choices = lanChoices(hub)
  const addresses = choices.map((i) => i.address)
  const [draft, setDraft] = useState<string[]>()
  const selected = draft ?? hub.lanBindHosts ?? addresses
  const missing = selected.filter((ip) => !addresses.includes(ip))
  const all = addresses.length > 0 && addresses.every((ip) => selected.includes(ip))
  const apply = () =>
    void controller.runManage(
      selected.length ? { action: 'setLan', enabled: true, hosts: [...selected] } : { action: 'setLan', enabled: false }
    )
  return (
    <div className="hb-scope">
      <label>
        <v-checkbox
          checked={all}
          disabled={controller.busy}
          onchange={(e) => setDraft(e.detail.checked ? addresses : [])}
        />
        {t('hub.all')}
      </label>
      {choices.map(({ address, name }, index) => (
        <label key={address}>
          <v-checkbox
            checked={selected.includes(address)}
            disabled={controller.busy}
            onchange={(e) =>
              setDraft(e.detail.checked ? [...selected, address] : selected.filter((ip) => ip !== address))
            }
          />
          {t('hub.lan')} {index + 1} · {name} <code>{address}</code>
        </label>
      ))}
      {missing.map((ip) => (
        <label key={ip}>
          <v-checkbox
            checked
            disabled={controller.busy}
            onchange={() => setDraft(selected.filter((value) => value !== ip))}
          />
          {t('hub.missingIp')} <code>{ip}</code>
        </label>
      ))}
      <small>{t('hub.scopeHint')}</small>
      <v-button
        className="hb-btn hb-btn--primary hb-btn--sm"
        size="sm"
        disabled={controller.busy || (!draft && hub.lanBindHosts !== null && hub.allowLan) || missing.length > 0}
        onClick={apply}
      >
        {t('hub.apply')}
      </v-button>
      {hub.lanUrls.map((url) => (
        <div key={url} className="hb-nodes-row">
          <code>{url}</code>
          <CopyButton text={url} />
        </div>
      ))}
    </div>
  )
}

export function CurrentConnection({ path, diagnostics }: {
  path?: HubStatus['connectionPath']
  diagnostics?: HubStatus['directDiagnostics']
}) {
  const t = useT()
  const { conn, reconnectPaused } = useConnectionRuntime()
  const remotePaused = useContext(RemotePausedContext)
  const state = connectionTone(conn.state, t)
  const paused = conn.state !== 'connected' && (remotePaused || reconnectPaused)
  function label() {
    if (paused && remotePaused === 'quota') return t('conn.relayQuotaShort')
    if (paused) return t('conn.pausedShort')
    if (conn.state !== 'connected') return state.label
    const network = diagnostics?.network
    if (!conn.endpointKind && network && (path === 'p2p' || path === 'p2p-lan')) {
      const scope = network.scope === 'lan' ? t('hub.pathLanP2p')
        : network.scope === 'public' ? t('hub.pathPublic') : t('hub.pathP2p')
      return scope + (network.family === 6 ? ' · IPv6' : ' · IPv4')
    }
    switch (conn.endpointKind ?? path) {
      case 'loopback': return t('conn.local')
      case 'ws': return t('hub.pathWs')
      case 'lan': return t('hub.pathLan')
      case 'p2p-lan': return t('hub.pathLanP2p')
      case 'p2p': return t('hub.pathP2p')
      case 'official': return t('hub.official')
      case 'custom': return t('hub.pathCustom')
      default: return t('hub.pathUnknown')
    }
  }
  return (
    <span className="hb-current-connection" role="status" aria-atomic="true">
      <StatusDot tone={paused ? 'warning' : state.tone} pulse={!paused && state.pulse} />
      {t('hub.currentPath')}
      <b>{label()}</b>
    </span>
  )
}

export function Networks({
  current,
  controller,
  official,
  custom,
  website
}: {
  current?: ReactNode
  controller: HubStatusController
  official: ReactNode
  custom: ReactNode
  website: ReactNode
}) {
  const t = useT()
  const { status: hub, busy, runManage } = controller
  const [open, setOpen] = useState('')
  if (!hub) return null
  const toggle = (key: string) => setOpen(open === key ? '' : key)
  const badge = describeHubLinkState(hub.officialLinkState, {
    loaded: true,
    enabled: hub.allowOfficial,
    online: hub.officialOnline,
    rttMs: hub.officialRttMs,
    disabledKey: 'hub.lanOff',
    t
  })
  const rows = [
    {
      id: 'lan',
      title: t('hub.lan'),
      enabled: hub.allowLan,
      info: !hub.allowLan
        ? t('hub.lanOff')
        : hub.lanBindHosts
          ? t('hub.scope', { count: hub.lanBindHosts.length })
          : t('hub.wild'),
      body: <LanScope hub={hub} controller={controller} key={JSON.stringify([hub.allowLan, hub.lanBindHosts])} />
    },
    { id: 'official', title: t('hub.official'), enabled: hub.allowOfficial, info: badge.label, body: official },
    {
      id: 'custom',
      title: t('hub.custom'),
      info: t('hub.customCount', { count: hub.upstreams.length }),
      body: (
        <>
          {custom}
          {website}
        </>
      )
    }
  ]
  return (
    <>
      <div className="hb-network-title">
        <strong>{t('hub.networks')}</strong>
        {current}
        <small>{t('hub.netHint')}</small>
      </div>
      <section className="hb-networks">
        {rows.map((row) => (
          <div key={row.id}>
            <div className="hb-network-row">
              <v-button className="hb-btn hb-btn--ghost" aria-expanded={open === row.id} onClick={() => toggle(row.id)}>
                {row.id === 'lan' ? (
                  <WifiIcon size={17} />
                ) : row.id === 'official' ? (
                  <CloudIcon size={17} />
                ) : (
                  <ServerIcon size={17} />
                )}
                <strong>{row.title}</strong>
                <span>{row.info}</span>
                <ChevronRightIcon size={15} />
              </v-button>
              {row.enabled !== undefined && (
                <v-switch
                  checked={row.enabled}
                  disabled={busy}
                  aria-label={row.title}
                  onchange={(e) => {
                    if (row.id === 'lan') {
                      if (e.detail.checked) setOpen('lan')
                      const hosts = hub.lanBindHosts ?? lanChoices(hub).map((i) => i.address)
                      if (e.detail.checked && !hosts.length) return
                      void runManage({
                        action: 'setLan',
                        enabled: e.detail.checked,
                        hosts: e.detail.checked ? [...hosts] : undefined
                      })
                    } else void runManage({ action: 'setOfficial', enabled: e.detail.checked })
                  }}
                />
              )}
            </div>
            <div className="hb-network-body" hidden={open !== row.id}>
              {row.body}
            </div>
          </div>
        ))}
      </section>
      {hub.lanLastError && <Banner variant="warning">{hub.lanLastError}</Banner>}
      {hub.lanBindHosts?.some((ip) => !hub.lanCandidates?.some((i) => i.address === ip)) && (
        <Banner variant="warning">{t('hub.missingIp')}</Banner>
      )}
    </>
  )
}

export function ConnectionCards({
  controller,
  onOpen
}: {
  controller: HubStatusController
  onOpen(kind: AccessKind): void
}) {
  const t = useT()
  return (
    <div className="hb-connect-cards">
      {(['node', 'device'] as const).map((kind) => {
        const node = kind === 'node'
        const enabled = controller.status?.accessEnabled?.[kind] ?? false
        const title = t(node ? 'prefs.connectionNodes' : 'prefs.connectionAccess')
        const toggle = () =>
          void controller.runManage({ action: 'setAccess', kind, enabled: !enabled, preserveLan: true })
        return (
          <article key={kind} data-kind={kind}>
            <v-switch aria-label={title} checked={enabled} disabled={controller.busy} onchange={toggle} />
            <svg viewBox="0 0 190 75" aria-hidden="true">
              {node ? (
                <>
                  <path d="M9 9h71v42H9zM40 51l-2 11h-9 32-9l-2-11M124 58V24q0-3 3-3h49q3 0 3 3v34M117 58h69l-5 6h-59z" />
                  <path d="M90 30h23l-5-5m5 15H90l5 5M34 25l6 5-6 5m12 0h8m98 0v10m-5-5h10" />
                </>
              ) : (
                <>
                  <rect x="17" y="13" width="82" height="45" rx="4" />
                  <rect x="140" y="6" width="34" height="58" rx="6" />
                  <path d="M9 58h98l-5 6H14zM153 59h8m-50-24h17M48 26h7v7h-7zM61 26h7v7h-7zM48 39h7v7h-7zM61 39h3v6h4m82-10 5 5 9-10" />
                </>
              )}
            </svg>
            <strong>{title}</strong>
            <small>{t(node ? 'hub.meshHint' : 'hub.webHint')}</small>
            <v-button
              className="hb-btn hb-btn--primary"
              disabled={controller.busy}
              onClick={() => (enabled ? onOpen(kind) : toggle())}
            >
              {enabled ? t(node ? 'hub.meshAction' : 'hub.webAction') : t('hub.startAccess')}
            </v-button>
          </article>
        )
      })}
    </div>
  )
}
