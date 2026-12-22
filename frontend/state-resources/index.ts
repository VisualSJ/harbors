import { useMemo } from 'react'
import { RPC_METHOD, resourceHost, type RequestResults } from '@harbor/contracts'
import { isLanClient, sharedProtocolClient as client } from '../protocol-client/index.js'

type Scope = { sessionId?: string; turnId?: string; host?: string }
type Part = RequestResults['resource.read']

// Keep the source host bound to the resource, even when the active panel changes.
export function useResources({
  sessionId,
  turnId,
  host = resourceHost(sessionId ?? '')
}: Scope) {
  return useMemo(
    () => ({
      forward: !!host || isLanClient(),
      localAction: !host && sessionId && turnId && client.canUseFinder?.()
        ? (path: string, action: 'reveal' | 'open', parent?: string) =>
            client.localResource({ sessionId, turnId, path, action, parent: parent ?? '' })
        : undefined,
      async load(path: string, signal: AbortSignal, parent?: string) {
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
          if (!res.ok) throw Error(res.error.message)
          const part = res.value
          if (part.size > 128 * 1024 * 1024 || (revision && part.revision !== revision))
            throw Error('文件已变化，请重新打开')
          revision = part.revision
          const bytes = Uint8Array.from(atob(part.data), (c) => c.charCodeAt(0))
          chunks.push(bytes)
          offset += bytes.length
          if (offset === part.size) return { blob: new Blob(chunks, { type: part.mime }), name: part.name }
          if (!bytes.length || offset > part.size) throw Error('文件传输中断')
        }
      }
    }),
    [sessionId, turnId, host]
  )
}
