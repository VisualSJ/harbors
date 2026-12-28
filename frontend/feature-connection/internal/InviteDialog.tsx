import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { HubInviteResult, HubStatus } from '@harbor/contracts'
import { Banner, Modal, useT } from '../../design-system/index.js'
import { connectionService } from '../../state-connection/index.js'
import { lanChoices, type AccessKind } from './ConnectionOverview.js'
import { PairQrCard } from './PairQrCard.js'

type Route = { value: string; label: string; hubId: string; host?: string }

function Ticket({ kind, route, target }: { kind: AccessKind; route: Route; target: string }) {
  const [invite, setInvite] = useState<HubInviteResult>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const seqRef = useRef(0)
  const mountedRef = useRef(false)
  const targetRef = useRef(target)
  targetRef.current = target
  const t = useT()

  async function issue() {
    const host = target
    const seq = ++seqRef.current
    setBusy(true)
    setError('')
    try {
      const res = await connectionService.hubManage(
        {
          action: 'createInvite',
          kind,
          hubId: route.hubId,
          host: route.host
        },
        host
      )
      if (!mountedRef.current || targetRef.current !== host || seq !== seqRef.current) return
      if (!res.ok) {
        setError(res.error.message)
        return
      }
      setInvite(res.value.invite)
      return res.value.invite?.url
    } finally {
      if (mountedRef.current && seq === seqRef.current && targetRef.current === host) setBusy(false)
    }
  }

  // The parent keys each ticket by target, route and kind. Never reuse an old QR.
  useEffect(() => {
    mountedRef.current = true
    const timer = setTimeout(() => void issue(), 0)
    return () => {
      clearTimeout(timer)
      mountedRef.current = false
      seqRef.current++
    }
  }, [])

  return (
    <>
      {error && <Banner variant="danger">{error}</Banner>}
      {invite && (
        <PairQrCard
          {...invite}
          busy={busy}
          onRefresh={issue}
          node={kind === 'node'}
          title={kind === 'node' ? t('hub.nodeShare') : undefined}
          warning={invite.pairWebWarning}
        />
      )}
      <v-button className="hb-btn hb-btn--ghost hb-btn--sm" disabled={busy} size="sm" onClick={() => void issue()}>
        {t(invite ? 'hub.refreshInvite' : 'hub.generateInvite')}
      </v-button>
    </>
  )
}

export function InviteDialog({
  kind,
  hub,
  target,
  children,
  close
}: {
  kind: AccessKind
  hub: HubStatus
  target: string
  children?: ReactNode
  close(): void
}) {
  const t = useT()
  const initialRequests = useRef(new Set(hub.pending.map((r) => r.requestId)))
  useEffect(() => {
    if (hub.pending.some((r) => r.kind === kind && !initialRequests.current.has(r.requestId))) close()
  }, [hub.pending, kind, close])
  const routes: Route[] = []
  if (hub.allowLan)
    lanChoices(hub).forEach(({ address }, i) => {
      if (!hub.lanInterfaces?.some((x) => x.address === address)) return
      routes.push({
        value: 'lan:' + address,
        label: t('hub.lan') + ' ' + (i + 1) + ' · ' + address,
        host: address,
        hubId: 'lan'
      })
    })
  if (hub.officialOnline && hub.allowOfficial)
    routes.push({ value: 'official', label: t('hub.official'), hubId: 'official' })
  for (const u of hub.upstreams) {
    if (u.enabled && u.online) routes.push({ value: 'hub:' + u.hubId, label: u.name, hubId: u.hubId })
  }
  const saved = hub.allowLan && hub.inviteHosts?.[kind]
  const [selected, select] = useState(() => (saved ? 'lan:' + saved : routes[0]?.value))
  const current = routes.find((r) => r.value === selected)
  const enabled = hub.accessEnabled?.[kind]
  const missing = !current && selected
  return (
    <Modal
      open
      size="sm"
      title={t(kind === 'node' ? 'prefs.connectionNodes' : 'prefs.connectionAccess')}
      onClose={close}
    >
      <div className="hb-connection-invite">
        {!enabled || !routes.length ? (
          <Banner variant="warning">{t(enabled ? 'hub.none' : 'hub.startAccess')}</Banner>
        ) : (
          <>
            {routes.length > 1 || !current ? (
              <label className="hb-nodes-row">
                {t('hub.networks')}
                <v-select
                  aria-label={t('hub.networks')}
                  className="hb-select hb-select--default"
                  options={current ? routes : [{ label: t('hub.choose'), value: '', disabled: true }, ...routes]}
                  value={current?.value ?? ''}
                  onchange={(e) => select(e.detail.value)}
                />
              </label>
            ) : (
              <strong>{current.label}</strong>
            )}
            {missing && <Banner variant="warning">{t('hub.choose')}</Banner>}
            {current && (
              <Ticket
                key={JSON.stringify([kind, target, current.value, hub.lanPort])}
                route={current}
                kind={kind}
                target={target}
              />
            )}
          </>
        )}
        {enabled && children}
      </div>
    </Modal>
  )
}
