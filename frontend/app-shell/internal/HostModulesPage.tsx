import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { RPC_METHOD, type PluginStatus } from '@harbor/contracts'
import { Badge, Banner, useT } from '../../design-system/index.js'
import { WorkbenchPluginActionsContext, type SettingsPageProps } from '../../plugin-api/index.js'
import { sharedProtocolClient } from '../../protocol-client/index.js'

export interface HostBusinessModules {
  readonly task: boolean
  readonly bot: boolean
}

export const DEFAULT_HOST_BUSINESS_MODULES: HostBusinessModules = Object.freeze({
  task: true,
  bot: true
})

export function projectHostBusinessModules(
  rows: readonly PluginStatus[] | null | undefined
): HostBusinessModules {
  if (!Array.isArray(rows)) return DEFAULT_HOST_BUSINESS_MODULES
  const taskRow = rows.find((item) => item.id === 'task')
  const botRow = rows.find((item) => item.id === 'bot')
  return {
    task:
      taskRow?.business?.version === 1 && typeof taskRow.business.enabled === 'boolean'
        ? taskRow.business.enabled
        : true,
    bot:
      botRow?.business?.version === 1 && typeof botRow.business.enabled === 'boolean'
        ? botRow.business.enabled
        : true
  }
}

const localModulesListeners = new Set<(modules: HostBusinessModules) => void>()

export function subscribeLocalHostModules(
  listener: (modules: HostBusinessModules) => void
): () => void {
  localModulesListeners.add(listener)
  return () => {
    localModulesListeners.delete(listener)
  }
}

export function publishLocalHostModules(rows: readonly PluginStatus[]): void {
  const projected = projectHostBusinessModules(rows)
  for (const listener of localModulesListeners) {
    listener(projected)
  }
}

const BUSINESS_IDS = ['task', 'bot'] as const

export function HostModulesPage({ target, status }: SettingsPageProps) {
  const t = useT()
  const host = target
  const { actions: sessionActions, disabled: sessionActionsDisabled } = useContext(
    WorkbenchPluginActionsContext
  )

  const [busy, setBusy] = useState(false)
  const [rows, setRows] = useState<readonly PluginStatus[]>([])
  const [errorMessage, setErrorMessage] = useState('')

  const mountedRef = useRef(true)
  const hostRef = useRef(host)
  hostRef.current = host
  const seqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    status(false, busy)
  }, [busy, status])

  const loadStatus = useCallback(async (activeHost: string) => {
    const seq = ++seqRef.current
    const res = await sharedProtocolClient.callHost<PluginStatus[]>(
      activeHost,
      RPC_METHOD.DAEMON_PLUGINS,
      { action: 'status', businessVersion: 1 }
    )
    if (!mountedRef.current || seq !== seqRef.current || hostRef.current !== activeHost) {
      return
    }
    if (!res.ok) {
      setRows([])
      setErrorMessage(t('plugins.readFailed'))
      return
    }
    setRows(res.value)
    setErrorMessage('')
    if (!activeHost) {
      publishLocalHostModules(res.value)
    }
  }, [t])

  useEffect(() => {
    setRows([])
    setErrorMessage('')
    setBusy(false)
    void loadStatus(host)
    return () => {
      seqRef.current += 1
    }
  }, [host, loadStatus])

  const handleToggle = async (item: PluginStatus) => {
    const business = item.business
    if (
      (item.id !== 'task' && item.id !== 'bot') ||
      business?.version !== 1 ||
      typeof business.enabled !== 'boolean' ||
      !business.generation
    ) {
      return
    }
    const activeHost = host
    const seq = ++seqRef.current
    setBusy(true)
    setErrorMessage('')
    const res = await sharedProtocolClient.callHost<PluginStatus[]>(
      activeHost,
      RPC_METHOD.DAEMON_PLUGINS,
      {
        action: 'setEnabled',
        id: item.id,
        revision: item.revision,
        businessVersion: 1,
        generation: business.generation,
        enabled: !business.enabled
      }
    )
    if (!mountedRef.current || seq !== seqRef.current || hostRef.current !== activeHost) {
      return
    }
    setBusy(false)
    if (!res.ok) {
      setErrorMessage(res.error.message || t('plugins.changeFailed'))
      return
    }
    setRows(res.value)
    if (!activeHost) {
      publishLocalHostModules(res.value)
    }
  }

  const businessRows = BUSINESS_IDS.map(
    (id) => rows.find((item) => item.id === id) ?? { id, revision: 'builtin', rollback: false }
  )

  return (
    <section className="hb-pref-form">
      <p>{t('plugins.desc')}</p>
      <div className="hb-pref-card__actions">
        <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
          size="sm"
          disabled={busy}
          onClick={() => void loadStatus(host)}
        >
          {t('plugins.refresh')}
        </v-button>
      </div>
      <p className="hb-pref-card__desc">{t(host ? 'plugins.remoteHint' : 'plugins.localHint')}</p>
      {errorMessage ? <Banner variant="warning">{errorMessage}</Banner> : null}

      {businessRows.map((item) => {
        const label = item.id === 'task' ? t('plugins.taskLabel') : t('plugins.botLabel')
        const desc = item.id === 'task' ? t('plugins.taskDesc') : t('plugins.botDesc')
        const canToggle =
          item.business?.version === 1 &&
          typeof item.business.enabled === 'boolean' &&
          Boolean(item.business.generation)
        const enabled = canToggle ? item.business!.enabled : undefined
        return (
          <div key={item.id} className="hb-pref-row" data-testid={`host-module-row-${item.id}`}>
            <div className="hb-pref-row__meta">
              <strong>{label}</strong>
              <code>{item.id}</code>
              <Badge
                variant={
                  enabled === undefined ? 'warning' : enabled ? 'success' : 'neutral'
                }
              >
                {enabled === undefined
                  ? t('plugins.legacyHost')
                  : t(enabled ? 'plugins.enabled' : 'plugins.disabled')}
              </Badge>
              <span className="hb-pref-card__desc">{desc}</span>
            </div>
            <div className="hb-pref-row__actions">
              {canToggle ? (
                <v-button className={`hb-btn hb-btn--${enabled ? 'secondary' : 'primary'} hb-btn--sm`}
                  size="sm"
                  disabled={busy}
                  onClick={() => void handleToggle(item)}
                >
                  {t(enabled ? 'plugins.disable' : 'plugins.enable')}
                </v-button>
              ) : null}
            </div>
          </div>
        )
      })}

      {sessionActions.length > 0 ? (
        <div className="hb-pref-section" data-testid="session-module-toggles">
          <h4 className="hb-pref-section__title">{t('plugins.sessionModulesTitle')}</h4>
          <p className="hb-pref-card__desc">{t('plugins.sessionModulesHint')}</p>
          <div className="hb-pref-card__actions">
            {sessionActions.map((action) => (
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                key={action.id}
                size="sm"
                disabled={busy || sessionActionsDisabled}
                onClick={action.onSelect}
              >
                {action.label}
              </v-button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  )
}
