import { createContext, useCallback, useEffect, useState } from 'react'
import {
  hostKey,
  onHostId,
  resourceHost,
  type BotRecord,
  type WorkspaceInfo,
  type AgentCatalogEntry,
  type DefaultsRow,
  type RequestResults
} from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

export type SettingsOpenSessionOutcome =
  | { readonly status: 'opened' }
  | { readonly status: 'pending' }
  | { readonly status: 'inspected' }
  | { readonly status: 'unavailable'; readonly reason: 'not_found' | 'offline' | 'permission' | 'host_not_ready' }

type Snapshot = RequestResults['settings.read']
export const SettingsResources = createContext<{
  bots: readonly BotRecord[]
  projects: readonly WorkspaceInfo[]
  hostLabel: (id: string) => string
  hosts?: readonly { readonly id: string; readonly name: string }[]
  openSession?: (sessionId: string) => SettingsOpenSessionOutcome | void
} | null>(null)

export function useDefaults(connection: string, host = '', reconnectEpoch = 0) {
  const [loadedHost, setLoadedHost] = useState(host)
  const [catalog, setCatalog] = useState<AgentCatalogEntry[]>([])
  const [data, setData] = useState<Snapshot>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => setRevision((n) => n + 1), [])
  useEffect(() => {
    setLoadedHost(host)
    setCatalog([])
    setData(undefined)
    setError('')
    if (!connection) return
    return client.onServerEvent((event) => {
      if (!host && event.kind === 'settings') reload()
      if (host && event.kind === 'node' && (!event.payload.host || event.payload.host === host) &&
          (!event.payload.topic || event.payload.topic === 'settings')) reload()
    })
  }, [connection, host, reload])
  useEffect(() => {
    if (!connection) return
    const abort = new AbortController()
    if (host)
      void client
        .callHost<AgentCatalogEntry[]>(host, 'agent.catalog', {}, undefined, { signal: abort.signal })
        .then((r) => {
          if (!abort.signal.aborted && r.ok) setCatalog(r.value)
        })
    const read = host
      ? client.callHost<Snapshot>(host, 'settings.read', {}, undefined, { signal: abort.signal })
      : client.request('settings.read', {}, { signal: abort.signal })
    void read.then((result) => {
      if (abort.signal.aborted) return
      if (result.ok) {
        setData(
          host
            ? {
                ...result.value,
                rows: result.value.rows.map((row) => ({ ...row, id: hostKey(host, row.id) }))
              }
            : result.value
        )
        setError('')
      } else {
        setData((prev) => prev)
        setError(result.error.message)
      }
    })
    return () => abort.abort()
  }, [connection, host, revision, reconnectEpoch])
  return { data: loadedHost === host ? data : undefined, error, reload, catalog: loadedHost === host ? catalog : [] }
}

export const DefaultsContext = createContext<ReturnType<typeof useDefaults> | null>(null)

export const settings = {
  memory: (input: import('@harbor/contracts').RequestParams<'memory.manage'>) => {
    const host = resourceHost(input.bot)
    if (!host) return client.request('memory.manage', input)
    return client.callHost<RequestResults['memory.manage']>(host, 'memory.manage', {
      ...input,
      bot: onHostId(host, input.bot)
    })
  },
  evolutionStatus: (bot: string) => {
    const host = resourceHost(bot)
    if (!host) return client.request('evolution.status', { bot })
    return client.callHost<RequestResults['evolution.status']>(host, 'evolution.status', {
      bot: onHostId(host, bot)
    })
  },
  evolutionDismiss: (input: import('@harbor/contracts').RequestParams<'evolution.dismiss'>) => {
    const host = resourceHost(input.bot)
    if (!host) return client.request('evolution.dismiss', input)
    return client.callHost<RequestResults['evolution.dismiss']>(host, 'evolution.dismiss', {
      ...input,
      bot: onHostId(host, input.bot)
    })
  },
  evolutionRun: (input: import('@harbor/contracts').RequestParams<'evolution.run'>) => {
    const host = resourceHost(input.bot)
    if (!host) return client.request('evolution.run', input)
    return client.callHost<RequestResults['evolution.run']>(host, 'evolution.run', {
      ...input,
      bot: onHostId(host, input.bot)
    })
  },
  save: (row: DefaultsRow, explicitHost?: string, options?: { readonly confirmDangerousBypass?: boolean }) => {
    const host = explicitHost || resourceHost(row.id)
    const payload = {
      ...row,
      ...(options?.confirmDangerousBypass === true ? { confirmDangerousBypass: true } : {})
    }
    return host
      ? client.callHost<DefaultsRow>(host, 'settings.save', { ...payload, id: row.id ? onHostId(host, row.id) : '' })
      : client.request('settings.save', payload)
  },
  connect: () => client.connect(),
  autostart: (action: 'status' | 'enable' | 'disable', host = '') =>
    host ? client.callHost<RequestResults['daemon.autostart']>(host, 'daemon.autostart', { action }) : client.request('daemon.autostart', { action }),
  hubStatus: (host = '') => host ? client.callHost<RequestResults['hub.status']>(host, 'hub.status', {}) : client.request('hub.status', {}),
  hubManage: (input: import('@harbor/contracts').RequestParams<'hub.manage'>, host = '') =>
    host ? client.callHost<RequestResults['hub.manage']>(host, 'hub.manage', input) : client.request('hub.manage', input),
  onHubChanged: (refresh: () => void, host = '') =>
    client.onServerEvent((event) => {
      if ((!host && event.kind === 'hub') || (host && event.kind === 'node' && event.payload.host === host && (!event.payload.topic || event.payload.topic === 'settings'))) refresh()
    }),
}

// Older daemons only return a Codex catalog.
export function modelOptions(data: Snapshot, kind?: string) {
  if (data.modelOptions) return data.modelOptions.find((option) => option.kind === kind)
  if (kind === 'codex') return { input: 'catalog', models: data.codex }
  if (kind === 'claude' || kind === 'antigravity') return { input: 'text', models: [] }
}

// Older daemons do not advertise onDemand and must not receive the extended request.
export function useModelCatalog(host: string, spec?: NonNullable<Snapshot['modelOptions']>[number]) {
  const [result, setResult] = useState<{ host: string; kind: string; option: typeof spec }>()
  const [retry, setRetry] = useState(0)
  const discover = spec?.onDemand && spec.input === 'catalog' && !spec.models.length ? spec.kind : undefined
  useEffect(() => {
    setResult(undefined)
    if (!discover) return
    const abort = new AbortController()
    void client.callHost<Snapshot>(host, 'settings.read', { discoverModels: discover }, 20000,
      { signal: abort.signal }).then(response => {
      if (abort.signal.aborted) return
      const option = response.ok ? response.value.modelOptions?.find(item => item.kind === discover) : undefined
      setResult({ host, kind: discover, option })
    })
    return () => abort.abort()
  }, [host, discover, retry])
  const loaded = !!discover && result?.host === host && result.kind === discover
  return {
    option: loaded ? result.option ?? spec : spec,
    loading: discover && !loaded,
    failed: loaded && !result.option?.models.length,
    reload: () => setRetry(n => n + 1)
  }
}
