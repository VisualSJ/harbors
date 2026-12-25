import * as React from 'react'
import * as jsx from 'react/jsx-runtime'
import type { PluginId, PluginStatus } from '@harbor/contracts'
import * as api from '../../plugin-api/index.js'
import * as design from '../../design-system/index.js'

const entries: Partial<Record<PluginId, string[]>> = {
  chat: ['AgentChatPane'],
  task: ['TaskCenter', 'TaskEntry'],
  bot: [
    'BotHeaderActions',
    'CreateBotModal',
    'NewBotConversationModal',
    'RemoveBotModal',
    'BotProfile',
    'BotSidebarSection'
  ]
}
const host = globalThis as typeof globalThis & { __harborCandidate?: Record<string, unknown> }
const loaded = new Map<PluginId, { generation: string; style: HTMLStyleElement }>()
const listeners = new Set<() => void>()
let snapshot: PluginStatus[] = []
let errorCode: '' | 'offline' | 'changeFailed' | 'updateFailed' = ''
let errorPluginId = ''
let polling = false
const deferred = () => document.querySelector('[role="dialog"], [data-plugin-busy="true"]')
const rejected = new Set<string>()

export async function verifyPluginCssIntegrity(
  css: unknown,
  expectedIntegrity?: string
): Promise<string> {
  if (typeof css !== 'string') {
    throw Error('Invalid plugin CSS payload')
  }
  if (!expectedIntegrity) {
    if (css.length > 0) {
      throw Error('Missing plugin CSS integrity digest')
    }
    return css
  }
  const trimmed = expectedIntegrity.trim()
  const match = /^(sha256|sha384)-([A-Za-z0-9+/=]+)$/.exec(trimmed)
  if (!match) {
    throw Error('Unsupported plugin CSS integrity format')
  }
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw Error('WebCrypto subtle digest unavailable for plugin CSS verification')
  }
  const algo = match[1] === 'sha384' ? 'SHA-384' : 'SHA-256'
  const digest = await subtle.digest(algo, new TextEncoder().encode(css))
  const bytes = new Uint8Array(digest)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!)
  const actual = `${match[1]}-${btoa(binary)}`
  if (actual !== trimmed) {
    throw Error('Plugin CSS integrity mismatch')
  }
  return css
}

async function request(path = '', method = 'GET') {
  const response = await fetch('/api/plugins' + path, {
    method,
    credentials: 'same-origin',
    headers: { Authorization: 'Bearer ' + sessionStorage.getItem('harbor.local') }
  })
  if (!response.ok) throw Error('Plugin request failed (' + response.status + ')')
  return response.json()
}

export async function loadPluginRelease(status: PluginStatus) {
  const { id, revision, frontend } = status
  const old = loaded.get(id)
  if (old?.generation === frontend?.generation) return
  if (!frontend) {
    old?.style.remove()
    loaded.delete(id)
    api.replaceViews(id)
    return
  }
  if (rejected.has(frontend.generation)) throw Error('Failed generation')
  const rawCss = await request('/css/' + id + '/' + revision)
  const css = await verifyPluginCssIntegrity(rawCss, frontend.cssIntegrity)
  const script = document.createElement('script')
  script.integrity = frontend.integrity
  script.src = '/api/plugins/' + id + '/' + revision + '.js'
  host.__harborCandidate = undefined
  try {
    await new Promise<void>((resolve, reject) => {
      script.onload = () => resolve()
      script.onerror = () => reject(Error('Cannot load ' + id))
      document.head.append(script)
    })
  } finally {
    script.remove()
  }
  const views = host.__harborCandidate as Record<string, unknown> | undefined
  host.__harborCandidate = undefined
  let failed = false
  function fail() {
    if (failed) return
    failed = true
    if (loaded.get(id)?.generation === frontend?.generation) {
      loaded.get(id)?.style.remove()
      loaded.delete(id)
      api.replaceViews(id)
    }
    rejected.add(frontend!.generation)
    const current = snapshot.find((item) => item.id === id)
    if (current?.rollback && current.revision === revision) {
      void request('/rollback/' + id + '/' + revision, 'POST').catch(() => {})
    }
  }
  if (!views || !entries[id]?.every((name) => typeof views[name] === 'function')) {
    fail()
    throw Error('Invalid plugin exports: ' + id)
  }
  if (deferred()) return
  const style = document.createElement('style')
  style.dataset.harborRelease = id
  style.textContent = css
  document.head.append(style)
  old?.style.remove()
  loaded.set(id, { generation: frontend.generation, style })
  api.replaceViews(id, { views, revision, fail })
}

async function refresh() {
  if (polling) return
  polling = true
  try {
    snapshot = await request()
    errorCode = ''
    errorPluginId = ''
    // Script evaluation shares a single temporary export slot. Load in order.
    for (const item of snapshot) {
      if (deferred()) break
      try {
        await loadPluginRelease(item)
      } catch {
        errorCode = 'updateFailed'
        errorPluginId = item.id
      }
    }
  } catch {
    snapshot = []
    errorCode = 'offline'
    errorPluginId = ''
  } finally {
    polling = false
    for (const listener of listeners) listener()
  }
}

export interface ReleaseConnectionSource {
  getConnectionSnapshot(): { readonly state: string }
  onConnectionState(listener: (snapshot: { readonly state: string }) => void): () => void
}

let stopActiveReleasePolling: (() => void) | undefined

export function startReleases(
  shared: Record<string, unknown>,
  connection?: ReleaseConnectionSource
) {
  if (!document.querySelector('meta[name="harbor-local"]')) return false
  stopActiveReleasePolling?.()
  stopActiveReleasePolling = undefined
  Object.assign(host, {
    __harborSDK: Object.freeze({
      react: React,
      'react/jsx-runtime': jsx,
      'design-system': design,
      'plugin-api': Object.freeze({
        useReleaseState: api.useReleaseState,
        usePageShellSlots: api.usePageShellSlots,
        PageSlotPortal: api.PageSlotPortal,
        FeatureContent: api.FeatureContent,
        StandardExplorer: api.StandardExplorer,
        CollectionState: api.CollectionState,
        CommandBar: api.CommandBar
      }),
      ...shared
    })
  })
  const isConnected = () => !connection || connection.getConnectionSnapshot().state === 'connected'
  const isVisible = () => typeof document === 'undefined' || !document.hidden
  const poll = () => {
    if (sessionStorage.getItem('harbor.local') && isConnected() && isVisible()) {
      void refresh()
    }
  }
  poll()
  const timer = window.setInterval(poll, 3000)
  let wasConnected = isConnected()
  const unsubConn = connection?.onConnectionState((snap) => {
    const nowConnected = snap.state === 'connected'
    if (nowConnected && !wasConnected) {
      wasConnected = true
      poll()
    } else if (!nowConnected) {
      wasConnected = false
    }
  })
  const onVisibility = () => {
    if (isVisible() && isConnected()) poll()
  }
  document.addEventListener('visibilitychange', onVisibility)
  stopActiveReleasePolling = () => {
    window.clearInterval(timer)
    unsubConn?.()
    document.removeEventListener('visibilitychange', onVisibility)
  }
  return true
}

export interface ReleaseSettingsProps {
  readonly host?: string
  readonly manage?: (host: string, params: Record<string, unknown>) => Promise<PluginStatus[]>
  readonly status?: (dirty: boolean, busy: boolean, dirtyTabs?: readonly string[]) => void
}

export function ReleaseSettings({ host = '', manage, status }: ReleaseSettingsProps) {
  const t = design.useT()
  const { actions: sessionActions, disabled: sessionActionsDisabled } = React.useContext(
    api.WorkbenchPluginActionsContext
  )
  const [, render] = React.useReducer((n) => n + 1, 0)
  const [busy, setBusy] = React.useState(false)
  const [rows, setRows] = React.useState<PluginStatus[]>([])
  const [failureKey, setFailureKey] = React.useState<'' | 'plugins.readFailed' | 'plugins.changeFailed'>('')
  const mountedRef = React.useRef(true)
  const hostRef = React.useRef(host)
  hostRef.current = host
  const revision = React.useRef(0)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  React.useEffect(() => {
    status?.(false, busy)
  }, [busy, status])

  const readStatus = React.useCallback(async () => {
    if (!manage) return
    const targetHost = host
    const version = ++revision.current
    try {
      const result = await manage(targetHost, { action: 'status', businessVersion: 1 })
      if (!mountedRef.current || version !== revision.current || hostRef.current !== targetHost) {
        return
      }
      setRows(result)
      setFailureKey('')
    } catch {
      if (!mountedRef.current || version !== revision.current || hostRef.current !== targetHost) {
        return
      }
      setRows([])
      setFailureKey('plugins.readFailed')
    }
  }, [host, manage])

  React.useEffect(() => {
    setRows([])
    setFailureKey('')
    setBusy(false)
    if (manage) {
      void readStatus()
      return () => {
        revision.current++
      }
    }
    listeners.add(render)
    return () => {
      listeners.delete(render)
    }
  }, [host, manage, readStatus])

  const message = manage
    ? failureKey
      ? t(failureKey)
      : ''
    : errorCode === 'offline'
      ? t('plugins.offline')
      : errorCode === 'changeFailed'
        ? t('plugins.changeFailed')
        : errorCode === 'updateFailed'
          ? t('plugins.updateFailed', { id: errorPluginId })
          : ''

  async function change(item: PluginStatus, action: 'restart' | 'rollback' | 'setEnabled') {
    const business = action === 'setEnabled' ? item.business : undefined
    if (action === 'setEnabled' && !business) return
    const targetHost = host
    const version = ++revision.current
    setBusy(true)
    try {
      if (manage) {
        await manage(targetHost, {
          action,
          id: item.id,
          revision: item.revision,
          ...(business
            ? {
                businessVersion: 1,
                generation: business.generation,
                enabled: !business.enabled
              }
            : {})
        })
        if (!mountedRef.current || version !== revision.current || hostRef.current !== targetHost) {
          return
        }
        const next = await manage(targetHost, { action: 'status', businessVersion: 1 })
        if (!mountedRef.current || version !== revision.current || hostRef.current !== targetHost) {
          return
        }
        setRows(next)
        setFailureKey('')
      } else {
        const path = business
          ? '/business/' +
            item.id +
            '/' +
            item.revision +
            '/' +
            business.generation +
            '/' +
            (business.enabled ? 'disable' : 'enable')
          : '/' + action + '/' + item.id + '/' + item.revision
        await request(path, 'POST')
        await refresh()
      }
    } catch {
      if (manage) {
        if (mountedRef.current && version === revision.current && hostRef.current === targetHost) {
          setFailureKey('plugins.changeFailed')
        }
      } else {
        errorCode = 'changeFailed'
      }
    } finally {
      if (mountedRef.current && (!manage || (version === revision.current && hostRef.current === targetHost))) {
        setBusy(false)
      }
    }
  }

  const builtin = t('plugins.builtin')
  const list = manage ? rows : snapshot

  return (
    <section className="hb-pref-form">
      {manage && (
        <div className="hb-pref-card__actions">
          <design.Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void readStatus()}
          >
            {t('plugins.refresh')}
          </design.Button>
        </div>
      )}
      <p>{t(manage ? 'plugins.remoteHint' : 'plugins.localHint')}</p>
      {message && <design.Banner variant="warning">{message}</design.Banner>}
      {list.map((item) => (
        <div key={item.id} className="hb-pref-row" data-testid={`release-row-${item.id}`}>
          <div className="hb-pref-row__meta">
            <strong>{item.id}</strong>
            {(item.id === 'task' || item.id === 'bot') && (
              <design.Badge
                variant={
                  item.business?.version === 1 && typeof item.business.enabled === 'boolean'
                    ? item.business.enabled
                      ? 'success'
                      : 'neutral'
                    : 'warning'
                }
              >
                {!item.business
                  ? t('plugins.legacyHost')
                  : item.business.version !== 1 || typeof item.business.enabled !== 'boolean'
                    ? t('plugins.statusUnknown')
                    : t(item.business.enabled ? 'plugins.enabled' : 'plugins.disabled')}
              </design.Badge>
            )}
            <span>{t('plugins.frontendVersion', { version: item.frontend?.version ?? builtin })}</span>
            <span>{t('plugins.backendVersion', { version: item.backend?.version ?? builtin })}</span>
          </div>
          <div className="hb-pref-row__actions">
            {(item.id === 'task' || item.id === 'bot') &&
              item.business?.version === 1 &&
              typeof item.business.enabled === 'boolean' &&
              item.business.generation && (
                <design.Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void change(item, 'setEnabled')}
                >
                  {t(item.business.enabled ? 'plugins.disable' : 'plugins.enable')}
                </design.Button>
              )}
            <design.Button
              size="sm"
              disabled={busy || (!item.frontend && !item.backend)}
              onClick={() => void change(item, 'restart')}
            >
              {t('plugins.restart')}
            </design.Button>
            <design.Button
              size="sm"
              disabled={busy || !item.rollback}
              onClick={() => void change(item, 'rollback')}
            >
              {t('plugins.rollback')}
            </design.Button>
          </div>
        </div>
      ))}

      {sessionActions.length > 0 && (
        <div className="hb-pref-section" data-testid="session-module-toggles">
          <h4 className="hb-pref-section__title">{t('plugins.sessionModulesTitle')}</h4>
          <p className="hb-pref-card__desc">{t('plugins.sessionModulesHint')}</p>
          <div className="hb-pref-card__actions">
            {sessionActions.map((action) => (
              <design.Button
                key={action.id}
                size="sm"
                variant="secondary"
                disabled={busy || sessionActionsDisabled}
                onClick={action.onSelect}
              >
                {action.label}
              </design.Button>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
