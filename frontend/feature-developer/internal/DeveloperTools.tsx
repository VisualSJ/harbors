import type { DiagnosticPage, DiagnosticsSnapshot, Result } from '@harbor/contracts'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Badge, Banner, CpuIcon, PanelHeader, SegmentedControl, useT } from '../../design-system/index.js'
import { failed, matches, mergeRows, stats, type Row } from './feed.js'
import './developer.css'

interface Inspection {
  readonly plugins: readonly { id: string; subscriptions: number }[]
  readonly panels: readonly { id: string; pluginId: string; visible: boolean; subscriptions: number }[]
}
interface Props {
  readonly visible: boolean
  readonly connected?: boolean
  readonly connectionKey: string
  readonly host?: string
  readonly hosts?: readonly { readonly id: string; readonly name: string }[]
  readonly offline?: boolean
  readonly onHostChange?: (host: string) => void
  readonly inspect?: () => Inspection
  readonly readClient: (after: number) => DiagnosticPage
  readonly readServer: (after: number, signal: AbortSignal) => Promise<Result<DiagnosticsSnapshot>>
}

function duration(ms: number | undefined) {
  return ms === undefined ? '—' : ms.toFixed(1) + ' ms'
}
function time(ms: number) {
  const value = new Date(ms)
  return value.toTimeString().slice(0, 8) + '.' + String(value.getMilliseconds()).padStart(3, '0')
}

function Runtime({ snapshot, inspection, rows }: {
  snapshot?: DiagnosticsSnapshot['runtime']; inspection?: Inspection; rows: readonly Row[]
}) {
  const t = useT()
  const metrics = stats(rows)
  return <div className="hb-dev__runtime">
    <div className="hb-dev__metrics">
      {(['connections', 'sessions', 'subscriptions'] as const).map(field =>
        <div key={field}>{t(`dev.${field}`)}<strong>{snapshot?.[field] ?? t('dev.unknown')}</strong></div>)}
    </div>
    <h3>{t('dev.performance')}</h3>
    <div className="hb-dev__metrics">
      <div>{t('dev.samples')}<strong>{metrics.samples}</strong></div>
      <div>P50<strong>{duration(metrics.p50)}</strong></div>
      <div>P95<strong>{duration(metrics.p95)}</strong></div>
      <div>{t('dev.errors')}<strong>{metrics.errors}</strong></div>
    </div>
    {inspection && <>
      <h3>{t('dev.plugins')} · {inspection.plugins.length}</h3>
      {inspection.plugins.map(plugin => <div className="hb-dev__item" key={plugin.id}>
        <code>{plugin.id}</code><span>{t('dev.subscriptions')} {plugin.subscriptions}</span>
      </div>)}
      <h3>{t('dev.panels')} · {inspection.panels.length}</h3>
      {inspection.panels.map(panel => <div className="hb-dev__item" key={panel.id}>
        <span><b>{panel.pluginId}</b><br/><code>{panel.id}</code></span>
        <span>{t(panel.visible ? 'dev.visible' : 'dev.hidden')} · {t('dev.subscriptions')} {panel.subscriptions}</span>
      </div>)}
    </>}
  </div>
}

function Phase({ row }: { row: Row }) {
  const t = useT()
  return <span className="hb-dev__phase">
    {row.code ?? (row.outcome === 'unknown' ? t('dev.unknown') : row.outcome === 'cancelled'
      ? t('dev.cancelled') : t(row.phase === 'dropped' ? 'dev.discard' : `dev.${row.phase}`))}
    {row.count > 1 && ' ×' + row.count}
  </span>
}

function Timeline({ rows, traceId, back }: { rows: readonly Row[]; traceId: string; back: () => void }) {
  const t = useT()
  const chain = rows.filter(row => row.trace.traceId === traceId).reverse()
  const first = chain[0]?.timestampMs ?? 0
  return <section className="hb-dev__chain">
    <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={back}>‹ {t('dev.back')}</v-button>
    <h3>{t('dev.chain')}</h3>
    <code>{traceId}</code>
    {!chain.length && <p>{t('dev.unknown')}</p>}
    {chain.map(row => <details key={row.key} data-failed={failed(row)}>
      <summary>
        <code>+{row.timestampMs - first} ms</code> <b>{row.name}</b> <Phase row={row} />
        <div>{row.source} → {row.target} {row.durationMs !== undefined && ' · ' + duration(row.durationMs)}</div>
      </summary>
      <div className="hb-dev__ids">
        {Object.entries({
          spanId: row.trace.spanId, parentSpanId: row.trace.parentSpanId,
          connectionId: row.connectionId, pluginId: row.pluginId, instanceId: row.instanceId,
          rpcId: row.rpcId, approvalId: row.approvalId, workspaceId: row.workspaceId,
          sessionId: row.sessionId, turnId: row.turnId, seq: row.seq
        }).map(([field, value]) => value !== undefined && <div key={field}>{field} <code>{value}</code></div>)}
      </div>
    </details>)}
  </section>
}

export function DeveloperTools(props: Props) {
  const t = useT()
  const [runtime, setRuntime] = useState(false)
  const [paused, setPaused] = useState(false)
  const [query, setQuery] = useState('')
  const [failures, setFailures] = useState(false)
  const [selected, select] = useState<string>()
  const [rows, setRows] = useState<readonly Row[]>([])
  const [take, setTake] = useState(100)
  const [inspection, setInspection] = useState<Inspection>()
  const [snapshot, setSnapshot] = useState<DiagnosticsSnapshot['runtime']>()
  const [error, setError] = useState(false)
  const [drops, setDrops] = useState(0)
  const cursor = useRef({ client: 0, server: 0, dropped: 0, since: 0 })
  const services = useRef(props)
  useLayoutEffect(() => { services.current = props })

  // An incremental read is the observation channel. At most one is in flight.
  // Stop polling while hidden, disconnected, or when another tab or host is selected.
  const connected = props.connected ?? true
  useEffect(() => {
    if (!props.visible || paused || !props.connectionKey || !connected) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      let delay = 850
      try {
        const pos = cursor.current
        const result = await services.current.readServer(pos.server, signal)
        if (signal.aborted || pos !== cursor.current) return
        const server = result.ok ? result.value : undefined
        const client = services.current.readClient(pos.client)
        pos.client = client.cursor
        pos.server = server?.cursor ?? pos.server
        setError(!server)
        setSnapshot(server?.runtime)
        setInspection(services.current.inspect?.())
        const total = client.dropped + (server?.dropped ?? 0)
        const more = server?.hasMore || client.hasMore
        if (pos.dropped < 0 && server) pos.dropped = total
        if (client.records.length || server?.records.length) {
          setRows(previous => mergeRows(previous, client, server).filter(row => row.timestampMs >= pos.since))
        }
        if (server) setDrops(Math.max(0, total - pos.dropped))
        if (more) delay = 30
      } catch {
        if (!signal.aborted) setError(true)
      } finally {
        if (!signal.aborted) timer = setTimeout(refresh, delay)
      }
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [props.visible, props.connectionKey, paused, connected])

  function clear() {
    cursor.current = { ...cursor.current, since: Date.now(), dropped: -1 }
    setRows([])
    select(undefined)
    setDrops(0)
  }
  const filtered = useMemo(() => rows.filter(row =>
    (!failures || failed(row)) && matches(row, query)), [rows, query, failures])
  const showHostSelect = Boolean(props.onHostChange && props.hosts && (props.hosts.length > 1 || props.offline))
  return <v-panel padding="none" className="hb-panel">
    <PanelHeader title={<span className="hb-dev__title"><CpuIcon size={15} /> {t('dev.title')}</span>}
      actions={<>
      {showHostSelect && props.hosts && props.onHostChange && (
        <v-select className="hb-select hb-select--default"
          aria-label={t('prefs.targetHost')}
          value={props.host || 'local'}
          options={[
            ...props.hosts.map(item => ({ value: item.id || 'local', label: item.name })),
            ...(props.offline && props.host ? [{ value: props.host, label: t('prefs.offline'), disabled: true }] : [])
          ]}
          onchange={({ detail: { value: key } }) => props.onHostChange?.(key === 'local' ? '' : key)}
        />
      )}
      <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" aria-pressed={String(paused)} onClick={() => setPaused(!paused)}>
        {t(paused ? 'dev.resume' : 'dev.pause')}
      </v-button>
      <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={clear}>{t('dev.clear')}</v-button>
    </>} />
    <div className="hb-panel__body">
      <div className="hb-dev">
        {props.offline ? <Banner variant="warning">{t('prefs.offline')}</Banner> : <>
        <div className="hb-dev__bar">
          <SegmentedControl
            size="sm"
            ariaLabel={t('dev.title')}
            value={runtime ? 'runtime' : 'feed'}
            onChange={v => setRuntime(v === 'runtime')}
            options={[
              { value: 'feed', label: t('dev.feed'), badge: rows.length },
              { value: 'runtime', label: t('dev.runtime') }
            ]}
          />
          <Badge variant={drops ? 'warning' : 'neutral'}>{t('dev.dropped', { count: drops })}</Badge>
        </div>
        {error && <Banner variant="warning">{t('dev.unavailable')}</Banner>}
        {runtime ? <Runtime rows={rows} inspection={inspection} snapshot={snapshot} /> : <>
          <div className="hb-dev__bar">
            <v-input className="hb-input" type="search" placeholder={t('dev.filter')} aria-label={t('dev.filter')}
              value={query} oninput={e => { setQuery(e.detail.value); select(undefined) }} />
            <v-button className={`hb-btn hb-btn--${failures ? 'danger' : 'ghost'} hb-btn--sm`} size="sm" aria-pressed={String(failures)}
              onClick={() => { setFailures(!failures); select(undefined) }}>{t('dev.failures')}</v-button>
          </div>
          <div className="hb-dev__grid" data-selected={!!selected}>
            <div className="hb-dev__list">
              {filtered.length === 0 && <p>{t('dev.waiting')}</p>}
              {filtered.slice(0, take).map(row => <v-button type="button" className="hb-dev__row" key={row.key}
                data-failed={String(failed(row))} aria-pressed={String(row.trace.traceId === selected)}
                onClick={() => select(row.trace.traceId)}>
                <code>{time(row.timestampMs)}</code>
                <span><b>{row.name}</b><small>{row.source} → {row.target}</small></span>
                <span><Phase row={row}/><small>{duration(row.durationMs)}</small></span>
              </v-button>)}
              {filtered.length > take && <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={() => setTake(take + 100)}>{t('dev.more')}</v-button>}
            </div>
            {selected ? <Timeline key={selected} traceId={selected} rows={rows} back={() => select(undefined)} />
              : <div className="hb-dev__chain">{t('dev.hint')}</div>}
          </div>
        </>}
        <div className="hb-dev__note">{t('dev.privacy')}</div>
        </>}
      </div>
    </div>
  </v-panel>
}
