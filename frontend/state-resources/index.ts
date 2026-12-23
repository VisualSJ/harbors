import { useMemo } from 'react'
import { RPC_METHOD, resourceHost, type DefaultsRow, type RequestResults } from '@harbor/contracts'
import { isLanClient, sharedProtocolClient as client } from '../protocol-client/index.js'

type Scope = { sessionId?: string; turnId?: string; host?: string }
type Part = RequestResults['resource.read']
type SettingsSnapshot = RequestResults['settings.read']

async function appendLocalResourceRoot(dir: string): Promise<void> {
  const trimmed = dir.trim()
  if (!trimmed) throw Error('目录路径不能为空')
  for (let attempt = 0; attempt < 2; attempt++) {
    const readRes = await client.request('settings.read', {})
    if (!readRes.ok) throw Error(readRes.error.message)
    const snapshot = readRes.value as SettingsSnapshot
    const existing: DefaultsRow =
      snapshot.rows.find((row) => row.scope === 'global' && row.id === '') ?? {
        scope: 'global',
        id: '',
        version: 0,
        values: {}
      }
    const currentRoots = existing.values.resourceRoots ?? []
    if (currentRoots.includes(trimmed)) return
    const nextRow: DefaultsRow = {
      ...existing,
      values: {
        ...existing.values,
        resourceRoots: [...currentRoots, trimmed]
      }
    }
    const saveRes = await client.request('settings.save', nextRow)
    if (saveRes.ok) return
    if (saveRes.error.code === 'CONFLICT' && attempt === 0) continue
    throw Error(saveRes.error.message)
  }
}

// Keep the source host bound to the resource, even when the active panel changes.
export function useResources({
  sessionId,
  turnId,
  host = resourceHost(sessionId ?? '')
}: Scope) {
  return useMemo(
    () => {
      const forward = !!host || isLanClient()
      return {
        forward,
        localAction: !host && sessionId && turnId && client.canUseFinder?.()
          ? (path: string, action: 'reveal' | 'open', parent?: string) =>
              client.localResource({ sessionId, turnId, path, action, parent: parent ?? '' })
          : undefined,
        authorizeRoot: !forward ? appendLocalResourceRoot : undefined,
        async load(
          path: string,
          signal: AbortSignal,
          parent?: string,
          onProgress?: (loaded: number, total: number) => void
        ) {
          if (!sessionId || !turnId) throw Error('Not an available resource')
          const chunks: BlobPart[] = []
          let offset = 0
          let revision: string | undefined
          for (;;) {
            signal.throwIfAborted()
            const res = await client.callHost<Part>(
              host,
              RPC_METHOD.RESOURCE_READ,
              {
                sessionId,
                turnId,
                path,
                parent,
                offset,
                revision
              },
              undefined,
              { signal }
            )
            signal.throwIfAborted()
            if (!res.ok) {
              const err = Object.assign(Error(res.error.message), {
                code: typeof res.error.details?.resourceCode === 'string'
                  ? res.error.details.resourceCode
                  : undefined,
                suggestedRoot: typeof res.error.details?.suggestedRoot === 'string'
                  ? res.error.details.suggestedRoot
                  : undefined
              })
              throw err
            }
            const part = res.value
            if (part.size > 128 * 1024 * 1024 || (revision && part.revision !== revision))
              throw Error('文件已变化，请重新打开')
            revision = part.revision
            const bytes = Uint8Array.from(atob(part.data), (c) => c.charCodeAt(0))
            chunks.push(bytes)
            offset += bytes.length
            onProgress?.(offset, part.size)
            if (offset === part.size) {
              return {
                blob: new Blob(chunks, { type: part.mime }),
                name: part.name,
                kind: part.kind
              }
            }
            if (!bytes.length || offset > part.size) throw Error('文件传输中断')
          }
        }
      }
    },
    [sessionId, turnId, host]
  )
}
