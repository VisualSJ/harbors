import { createContext, type ComponentType, useEffect, useRef, useState } from 'react'
import { cliInstallArgs, type AgentCatalogEntry } from '@harbor/contracts'
import { Banner, useI18n } from '../../design-system/index.js'
import { useAgentsStore } from '../../state-agents/index.js'

export interface AgentInstallerProps {
  host: string
  hostName?: string
  onClose: () => void
  onInstalled?: (entry: AgentCatalogEntry) => void
  missingCli?: AgentCatalogEntry
}

export const AgentInstallerContext = createContext<ComponentType<AgentInstallerProps> | null>(null)

type Intent = { remove: string } | { cli: true }

export function AgentInstall({ host, hostName, entry, mode = 'bot', onReady }: {
  mode?: 'bot' | 'host' | 'agent' | 'cli'
  onReady?: (entry: AgentCatalogEntry) => void
  host: string
  hostName?: string
  entry?: AgentCatalogEntry | null
}) {
  const { t, locale } = useI18n()
  const zh = locale === 'zh'
  const state = useAgentsStore(s => s.pluginsByHost[host])
  const [intent, setIntent] = useState<Intent>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const readyRef = useRef(onReady)
  readyRef.current = onReady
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
  const manual = entry?.kind === 'acp' && zh && entry.installHint?.startsWith('Provide an ACP-compatible')
    ? '在目标主机的命令覆盖配置中指定兼容 ACP 的命令，例如 agy acp。配置完成后重新检测。'
    : entry?.installHint ?? entry?.defaultCommand
  const removeLabel = entry?.hasOverride ? t('prefs.adaptersRestoreBuiltin')
    : entry?.pluginSource === 'linked' ? t('prefs.adaptersUnlink') : t('prefs.adaptersRemove')
  const manageable = state?.snapshot?.canManageLocal && !state.error
  const displayError = error || (mode === 'bot' || mode === 'host' ? state?.error : null)
  const canConfirm = manageable && !busy && !state?.loading && !!intent && (
    'remove' in intent ? intent.remove === entry?.kind && (entry.source === 'plugin' || entry.hasOverride)
    : !!args && !entry?.installed
  )

  async function request(action: 'detect' | Intent) {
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
      if ('remove' in action) {
        const removed = await store.uninstallPlugin(action.remove, activeHost, { purgeData: false })
        if (!valid()) return
        if (!removed.ok) setError(removed.error.message)
        else setMessage(zh ? '适配器已更新。' : 'Adapter changes applied.')
        return
      }
      const result = await store.installCli(kind ?? '', activeHost)
      if (!valid()) return
      if (!result.ok) { setError(result.error.message); return }
      if (!result.value.catalog.some(item => item.kind === kind && item.installed)) {
        setError(t('agent.missing'))
      } else {
        setMessage(t('agent.completed'))
        const installed = result.value.catalog.find(item => item.kind === kind && item.installed)
        if (installed) readyRef.current?.(installed)
      }
    } finally {
      if (valid()) setBusy(false)
    }
  }

  return <div className="hb-agent-install">
    {entry && !entry.installed && <>
      <span>{t('agent.loaded')} · {t(entry.kind === 'acp' ? 'agent.configure' : 'agent.missing')}</span>
      {args && mode !== 'cli' && state?.snapshot && !state.loading && !state.error && !manageable &&
        <Banner>{zh ? '当前入口不支持安装 CLI。请在目标主机的完整工作台中打开 Agents，选择对应的 Agent 安装 CLI。'
          : 'To install the CLI, open Agents in the full workbench on the target host and select the agent.'}</Banner>}
      {args && manageable && <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={() => setIntent({ cli: true })}>
        {t('agent.install')}
      </v-button>}
      <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={() => void request('detect')}>{t('agent.check')}</v-button>
      {manual && <details><summary>{t('agent.manual')}</summary>
        <p>{manual}</p>
      </details>}
    </>}
    {manageable && mode === 'agent' && entry && <>
      {entry.installed && <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm"
        disabled={busy} onClick={() => void request('detect')}>{t('agent.check')}</v-button>}
      {(entry.source === 'plugin' || entry.hasOverride) && <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm"
        disabled={busy} onClick={() => setIntent({ remove: entry.kind })}>{removeLabel}</v-button>}
    </>}
    {intent && <Banner variant="warning">
      {'remove' in intent ? <span>{removeLabel} · {entry?.displayName} · {target} {zh ? '（保留配置数据）' : '(keep data)'}</span>
      : <>
        {t('agent.source', { host: target })}
        <code>npm {args?.join(' ')}</code>
      </>}
      <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={() => setIntent(undefined)}>{t('common.cancel')}</v-button>
      <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" disabled={!canConfirm}
        onClick={() => { if (canConfirm) void request(intent) }}>{'remove' in intent ? removeLabel : t('agent.confirm')}</v-button>
    </Banner>}
    {displayError && <Banner variant="danger">{displayError}</Banner>}
    <span role="status">{busy ? t('agent.busy') : message}</span>
  </div>
}
