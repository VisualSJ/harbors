import * as React from 'react'
import * as jsx from 'react/jsx-runtime'
import type { PluginId, PluginStatus } from '@harbor/contracts'
import * as api from '../../plugin-api/index.js'
import * as design from '../../design-system/index.js'
const entries: Partial<Record<PluginId, string[]>> = {
  chat: ['AgentChatPane'], task: ['TaskCenter', 'TaskEntry'],
  bot: ['BotHeaderActions', 'CreateBotModal', 'NewBotConversationModal', 'RemoveBotModal', 'BotProfile', 'BotSidebarSection']
}
const host = globalThis as typeof globalThis & { __harborCandidate?: Record<string, unknown> }
const loaded = new Map<PluginId, { generation: string; style: HTMLStyleElement }>()
const listeners = new Set<() => void>()
let snapshot: PluginStatus[] = []
let error = ''
let polling = false
const deferred = () => document.querySelector('[role="dialog"], [data-plugin-busy="true"]')
const rejected = new Set<string>()

export async function verifyPluginCssIntegrity(css: unknown, expectedIntegrity?: string): Promise<string> {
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
  } finally { script.remove() }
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
    const current = snapshot.find(item => item.id === id)
    if (current?.rollback && current.revision === revision) {
      void request('/rollback/' + id + '/' + revision, 'POST').catch(() => {})
    }
  }
  if (!views || !entries[id]?.every(name => typeof views[name] === 'function')) {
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
    error = ''
    // Script evaluation shares a single temporary export slot. Load in order.
    for (const item of snapshot) {
      if (deferred()) break
      try { await loadPluginRelease(item) } catch { error = 'Update failed: ' + item.id }
    }
  } catch { snapshot = []; error = 'Plugin service unavailable' }
  finally {
    polling = false
    for (const listener of listeners) listener()
  }
}

export function startReleases(shared: Record<string, unknown>) {
  if (!document.querySelector('meta[name="harbor-local"]')) return false
  Object.assign(host, { __harborSDK: Object.freeze({
    react: React, 'react/jsx-runtime': jsx, 'design-system': design,
    'plugin-api': { useReleaseState: api.useReleaseState }, ...shared
  }) })
  const poll = () => {
    if (sessionStorage.getItem('harbor.local')) void refresh()
  }
  poll()
  window.setInterval(poll, 3000)
  return true
}

interface ReleaseSettingsProps {
  host?: string
  manage?: (host: string, params: Record<string, unknown>) => Promise<PluginStatus[]>
}

export function ReleaseSettings({ host = '', manage }: ReleaseSettingsProps) {
  const zh = design.useI18n().locale === 'zh'
  const [, render] = React.useReducer(n => n + 1, 0)
  const [busy, setBusy] = React.useState(false)
  const [rows, setRows] = React.useState<PluginStatus[]>([])
  const [failure, setFailure] = React.useState('')
  const revision = React.useRef(0)
  const readStatus = React.useCallback(async () => {
    if (!manage) return
    const version = ++revision.current
    try {
      const result = await manage(host, { action: 'status', businessVersion: 1 })
      if (version === revision.current) {
        setRows(result)
        setFailure('')
      }
    } catch {
      if (version === revision.current) {
        setRows([])
        setFailure(zh ? '无法读取插件版本，请检查目标主机连接和管理功能支持情况。' : 'Cannot read versions. Check the target connection and support for plugin management.')
      }
    }
  }, [host, manage, zh])
  React.useEffect(() => {
    if (manage) {
      void readStatus()
      return () => { revision.current++ }
    }
    listeners.add(render)
    return () => { listeners.delete(render) }
  }, [manage, readStatus])
  const message = manage ? failure : error
  async function change(item: PluginStatus, action: 'restart' | 'rollback' | 'setEnabled') {
    const business = action === 'setEnabled' ? item.business : undefined
    if (action === 'setEnabled' && !business) return
    setBusy(true)
    try {
      if (manage) {
        await manage(host, {
          action, id: item.id, revision: item.revision,
          ...(business ? { businessVersion: 1, generation: business.generation, enabled: !business.enabled } : {})
        })
        await readStatus()
      } else {
        const path = business
          ? '/business/' + item.id + '/' + item.revision + '/' + business.generation + '/' + (business.enabled ? 'disable' : 'enable')
          : '/' + action + '/' + item.id + '/' + item.revision
        await request(path, 'POST')
        await refresh()
      }
    } catch {
      const text = zh ? '操作失败，请刷新后重试' : 'Change failed. Refresh and try again.'
      if (manage) setFailure(text)
      else error = text
    }
    finally { setBusy(false) }
  }
  const builtin = zh ? '内置' : 'Built-in'
  return <section className="hb-pref-form">
    {manage && <design.Button disabled={busy} onClick={() => void readStatus()}>{zh ? '刷新版本' : 'Refresh versions'}</design.Button>}
    {manage ? <p>{zh ? '操作将应用于所选主机，回滚会恢复上次发布前的前后端版本。' :
      'Changes apply to the selected host. Rollback restores the previous release.'}</p> : <p>{zh ? '关闭设置后应用界面更新。回滚会同时恢复上次发布前的前后端版本。' :
      'View updates apply after closing Settings. Rollback restores both sides of the previous release.'}</p>}
    {message && <design.Banner variant="warning">{message === 'Plugin service unavailable'
      ? (zh ? '插件服务离线，状态未知' : 'Plugin service offline · unknown') : message}</design.Banner>}
    {(manage ? rows : snapshot).map(item => <div key={item.id} className="hb-pref-actions">
      <strong>{item.id}</strong>
      {(item.id === 'task' || item.id === 'bot') && <span>
        {!item.business ? (zh ? '旧宿主，状态未知' : 'Legacy host · unknown')
          : item.business.version !== 1 || typeof item.business.enabled !== 'boolean'
            ? (zh ? '状态未知' : 'Unknown')
            : item.business.enabled ? (zh ? '已启用' : 'Enabled') : (zh ? '已停用' : 'Disabled')}
      </span>}
      {(item.id === 'task' || item.id === 'bot') && item.business?.version === 1 &&
        typeof item.business.enabled === 'boolean' && item.business.generation && (
        <design.Button disabled={busy} onClick={() => void change(item, 'setEnabled')}>
          {item.business.enabled ? (zh ? '停用' : 'Disable') : (zh ? '启用' : 'Enable')}
        </design.Button>
      )}
      <span>{zh ? '前端' : 'UI'} {item.frontend?.version ?? builtin}</span>
      <span>{zh ? '后端' : 'Server'} {item.backend?.version ?? builtin}</span>
      <design.Button disabled={busy || (!item.frontend && !item.backend)} onClick={() => void change(item, 'restart')}>
        {zh ? '重启' : 'Restart'}
      </design.Button>
      <design.Button disabled={busy || !item.rollback} onClick={() => void change(item, 'rollback')}>
        {zh ? '回滚' : 'Rollback'}
      </design.Button>
    </div>)}
  </section>
}
