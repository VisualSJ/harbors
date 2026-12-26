import { useEffect, useRef, useState } from 'react'
import { cliInstallArgs, type AgentCatalogEntry, type AgentPluginOnlineUpdateEntry } from '@harbor/contracts'
import { Banner, CopyButton, useT } from '../../design-system/index.js'
import { useAgentsStore } from '../../state-agents/index.js'

type Intent = { cli: true } | { plugin: AgentPluginOnlineUpdateEntry }

export function AgentInstall({ host, hostName, entry }: {
  host: string
  hostName?: string
  entry?: AgentCatalogEntry | null
}) {
  const t = useT()
  const state = useAgentsStore(s => s.pluginsByHost[host])
  const [intent, setIntent] = useState<Intent>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [available, setAvailable] = useState<readonly AgentPluginOnlineUpdateEntry[]>([])
  const mountedRef = useRef(true)
  const seqRef = useRef(0)
  const targetRef = useRef(host)
  targetRef.current = host
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; seqRef.current++ }
  }, [])

  const target = host ? [hostName, host].filter(Boolean).join(' · ') : hostName || t('agent.local')
  const args = entry && cliInstallArgs(entry.kind)
  const manual = entry?.installHint ?? entry?.defaultCommand
  const manageable = state?.snapshot?.canManageLocal && !state.error

  async function request(action: 'check' | 'detect' | Intent) {
    const seq = ++seqRef.current
    const activeHost = host
    const kind = entry?.kind
    const valid = () => mountedRef.current && seqRef.current === seq && targetRef.current === activeHost
    const store = useAgentsStore.getState()
    setBusy(true)
    setError('')
    setMessage('')
    setIntent(undefined)
    try {
      if (action === 'detect') {
        await store.loadPlugins(activeHost, { reload: true })
        return
      }
      const result = await (action === 'check' ? store.checkPluginUpdates(activeHost)
        : 'plugin' in action ? store.installOnlinePlugin(action.plugin, activeHost)
        : store.installCli(kind ?? '', activeHost))
      if (!valid()) return
      if (!result.ok) { setError(result.error.message); return }
      const items = result.value.updates?.filter(item => item.status === 'available_install') ?? []
      setAvailable(items)
      if (action === 'check') {
        if (!items.length) setMessage(t('agent.none'))
      } else if ('cli' in action && !result.value.catalog.some(item => item.kind === kind && item.installed)) {
        setError(t('agent.missing'))
      } else setMessage(t('agent.completed'))
    } finally {
      if (valid()) setBusy(false)
    }
  }

  return <div className="hb-agent-install">
    {entry && !entry.installed && <>
      <span>{t('agent.loaded')} · {t(entry.kind === 'acp' ? 'agent.configure' : 'agent.missing')}</span>
      {args && manageable && <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={() => setIntent({ cli: true })}>
        {t('agent.install')}
      </v-button>}
      <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={() => void request('detect')}>{t('agent.check')}</v-button>
      {manual && <details><summary>{t('agent.manual')}</summary>
        <code>{manual}</code> <CopyButton size="sm" text={manual} />
      </details>}
    </>}
    {manageable && <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={busy} onClick={() => void request('check')}>
      {t('agent.plugins')}
    </v-button>}
    {available.map(plugin => <v-button className="hb-btn hb-btn--secondary hb-btn--sm" key={plugin.id} size="sm" disabled={busy} onClick={() => setIntent({ plugin })}>
      {plugin.displayName} · v{plugin.remoteVersion}
    </v-button>)}
    {intent && <Banner variant="warning">
      {'cli' in intent ? <>
        {t('agent.source', { host: target })}
        <code>npm {args?.join(' ')}</code>
      </> : <>{t('agent.pluginConfirm', { host: target, name: intent.plugin.displayName + ' · v' + intent.plugin.remoteVersion })}
        <code>{intent.plugin.downloadUrl}</code></>}
      <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={() => setIntent(undefined)}>{t('common.cancel')}</v-button>
      <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" disabled={!manageable || busy}
        onClick={() => void request(intent)}>{t('agent.confirm')}</v-button>
    </Banner>}
    {(error || state?.error) && <Banner variant="danger">{error || state?.error}</Banner>}
    <span role="status">{busy ? t('agent.busy') : message}</span>
  </div>
}
