import { createContext, useCallback, useEffect, useState } from 'react'
import { RPC_METHOD, type DefaultsRow, type LanStatus, type RequestResults } from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

type Snapshot = RequestResults['settings.read']
export function useDefaults(connection: string) {
  const [data, setData] = useState<Snapshot>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => setRevision(n => n + 1), [])
  useEffect(() => {
    setData(undefined)
    setError('')
    if (!connection) return
    return client.onServerEvent(event => {
      if (event.kind === 'settings') reload()
    })
  }, [connection, reload])
  useEffect(() => {
    if (!connection) return
    const abort = new AbortController()
    void client.request('settings.read', {}, { signal: abort.signal }).then(result => {
      if (abort.signal.aborted) return
      if (result.ok) setData(result.value)
      setError(result.ok ? '' : result.error.message)
    })
    return () => abort.abort()
  }, [connection, revision])
  return { data, error, reload }
}

export const DefaultsContext = createContext<ReturnType<typeof useDefaults> | null>(null)

export const settings = {
  save: (row: DefaultsRow) => client.request('settings.save', row),
  connection: () => client.getConfig(),
  connect: (config: { wsUrl: string; token: string }) => client.connect(config),
  disconnect: () => client.disconnect(),
  lan: (method: LanMethod, params?: unknown) => client.call<LanStatus>(method, params),
  onLanChanged: (refresh: () => void) => client.onServerEvent(event => {
    if (event.kind === 'lan') refresh()
  })
}

export type LanMethod = typeof RPC_METHOD.LAN_STATUS | typeof RPC_METHOD.LAN_DECIDE |
  typeof RPC_METHOD.LAN_ENABLE | typeof RPC_METHOD.LAN_DISABLE | typeof RPC_METHOD.LAN_REVOKE

// Older daemons only return a Codex catalog.
export function modelOptions(data: Snapshot, kind?: string) {
  if (data.modelOptions) return data.modelOptions.find(option => option.kind === kind)
  if (kind === 'codex') return { input: 'catalog', models: data.codex }
  if (kind === 'claude' || kind === 'antigravity') return { input: 'text', models: [] }
}
