import { createContext, useCallback, useEffect, useState } from 'react'
import {
  createHarborError, err, hostKey,
  onHostId,
  resourceHost,
  type BotRecord,
  type WorkspaceInfo,
  type AgentCatalogEntry,
  type AgentModelOptions,
  type DefaultsRow,
  type RequestResults
} from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

export type SettingsOpenSessionOutcome =
  | { readonly status: 'opened' }
  | { readonly status: 'pending' }
  | { readonly status: 'inspected' }
  | { readonly status: 'unavailable'; readonly reason: 'catalog_failed' | 'not_found' | 'offline' | 'permission' | 'host_not_ready' }

type Snapshot = RequestResults['settings.read']
export const SettingsResources = createContext<{
  bots: readonly BotRecord[]
  projects: readonly WorkspaceInfo[]
  hostLabel: (id: string) => string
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
    let timer: ReturnType<typeof setTimeout> | null = null
    const off = settings.onSettingsChanged(() => {
      if (timer !== null) return
      timer = setTimeout(() => {
        timer = null
        reload()
      }, 80)
    }, host)
    return () => {
      if (timer !== null) clearTimeout(timer)
      off()
    }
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
    const read = settings.read(host, abort.signal)
    void read.then((result) => {
      if (abort.signal.aborted) return
      if (result.ok && Array.isArray(result.value?.rows)) {
        setData(result.value)
        setError('')
      } else if (!result.ok) {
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
  async read(host = '', signal?: AbortSignal) {
    if (!host) return client.request('settings.read', {}, signal ? { signal } : undefined)
    const result = await client.callHost<Snapshot>(host, 'settings.read', {}, undefined, signal ? { signal } : undefined)
    if (!result.ok || !Array.isArray(result.value?.rows)) return result
    const rows = result.value.rows.map(row =>
      row.scope === 'bot' || row.scope === 'workspace' ? { ...row, id: hostKey(host, row.id) } : row
    )
    return { ...result, value: { ...result.value, rows } }
  },
  save: (row: DefaultsRow, explicitHost?: string) => {
    const owner = row.scope === 'bot' || row.scope === 'workspace' ? resourceHost(row.id) : ''
    if (owner && explicitHost !== undefined && owner !== explicitHost) {
      return Promise.resolve(err(createHarborError('INVALID_ARGUMENT', 'Settings target belongs to another host')))
    }
    const host = explicitHost || owner
    const wireId = owner ? onHostId(owner, row.id) : row.id
    return host
      ? client.callHost<DefaultsRow>(host, 'settings.save', { ...row, id: wireId })
      : client.request('settings.save', { ...row, id: wireId })
  },
  onSettingsChanged: (refresh: () => void, host = '') =>
    client.onServerEvent((event) => {
      if (!host && event.kind === 'settings') refresh()
      if (
        !host &&
        event.kind === 'node' &&
        !event.payload.host &&
        event.payload.topic === 'catalog'
      ) {
        refresh()
      }
      if (
        host &&
        event.kind === 'node' &&
        (!event.payload.host || event.payload.host === host) &&
        (!event.payload.topic || event.payload.topic === 'settings' || event.payload.topic === 'catalog')
      ) {
        refresh()
      }
    }),
  discoverModels: async (
    host: string,
    kind: string,
    signal?: AbortSignal
  ): Promise<AgentModelOptions | undefined> => {
    const response = await client.callHost<Snapshot>(
      host,
      'settings.read',
      { discoverModels: kind },
      20000,
      signal ? { signal } : undefined
    )
    return response.ok ? response.value.modelOptions?.find((item) => item.kind === kind) : undefined
  }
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
    void settings.discoverModels(host, discover, abort.signal).then(option => {
      if (abort.signal.aborted) return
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
