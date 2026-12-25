import { useMemo } from 'react'
import {
  RPC_METHOD,
  parseResourceRef,
  resourceHost,
  type RequestResults,
  type ResourceMediaKind
} from '@harbor/contracts'
import { isLanClient, sharedProtocolClient as client } from '../protocol-client/index.js'

type Scope = { sessionId?: string; turnId?: string; host?: string }
type Part = RequestResults['resource.read']

export interface ResourceProbeMeta {
  readonly size: number
  readonly mime: string
  readonly name: string
  readonly kind?: ResourceMediaKind
  readonly revision: string
  readonly initialChunk?: Uint8Array<ArrayBuffer>
}

function toResourceError(resError: { readonly message: string; readonly details?: Record<string, unknown> }): Error {
  return Object.assign(Error(resError.message), {
    code:
      typeof resError.details?.resourceCode === 'string'
        ? resError.details.resourceCode
        : undefined
  })
}

function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
}

// Keep the source host bound to the resource, even when the active panel changes.
export function useResources({
  sessionId,
  turnId,
  host = resourceHost(sessionId ?? '')
}: Scope) {
  return useMemo(() => {
    const forward = !!host || isLanClient()
    return {
      forward,
      localAction:
        !host && sessionId && turnId && client.canUseFinder?.()
          ? (path: string, action: 'reveal' | 'open', parent?: string) =>
              client.localResource({
                sessionId,
                turnId,
                path: parseResourceRef(path).path,
                action,
                parent: parent ? parseResourceRef(parent).path : ''
              })
          : undefined,
      async probe(rawPath: string, signal: AbortSignal, rawParent?: string): Promise<ResourceProbeMeta> {
        if (!sessionId || !turnId) throw Error('Not an available resource')
        const path = parseResourceRef(rawPath).path
        const parent = rawParent ? parseResourceRef(rawParent).path : undefined
        signal.throwIfAborted()
        let res = await client.callHost<Part>(
          host,
          RPC_METHOD.RESOURCE_READ,
          { sessionId, turnId, path, parent, offset: 0, metaOnly: true },
          undefined,
          { signal }
        )
        signal.throwIfAborted()
        // Fallback for older V1 peers whose strict schema does not recognize `metaOnly`.
        if (!res.ok && res.error.code === 'INVALID_ARGUMENT') {
          res = await client.callHost<Part>(
            host,
            RPC_METHOD.RESOURCE_READ,
            { sessionId, turnId, path, parent, offset: 0 },
            undefined,
            { signal }
          )
          signal.throwIfAborted()
          if (!res.ok) throw toResourceError(res.error)
          const part = res.value
          if (part.size > 128 * 1024 * 1024) throw Error('文件过大，请通过其他方式传输')
          return {
            size: part.size,
            mime: part.mime,
            name: part.name,
            kind: part.kind,
            revision: part.revision,
            initialChunk: part.data ? decodeBase64(part.data) : undefined
          }
        }
        if (!res.ok) throw toResourceError(res.error)
        const part = res.value
        if (part.size > 128 * 1024 * 1024) throw Error('文件过大，请通过其他方式传输')
        return {
          size: part.size,
          mime: part.mime,
          name: part.name,
          kind: part.kind,
          revision: part.revision
        }
      },
      async load(
        rawPath: string,
        signal: AbortSignal,
        rawParent?: string,
        onProgress?: (loaded: number, total: number) => void,
        seed?: ResourceProbeMeta,
        options?: { readonly autoInline?: boolean }
      ) {
        if (!sessionId || !turnId) throw Error('Not an available resource')
        const path = parseResourceRef(rawPath).path
        const parent = rawParent ? parseResourceRef(rawParent).path : undefined
        const chunks: BlobPart[] = []
        let offset = 0
        let revision: string | undefined = seed?.revision
        if (seed?.initialChunk && seed.initialChunk.byteLength > 0) {
          chunks.push(seed.initialChunk)
          offset = seed.initialChunk.byteLength
          onProgress?.(offset, seed.size)
          if (offset === seed.size) {
            return {
              blob: new Blob(chunks, { type: seed.mime }),
              name: seed.name,
              kind: seed.kind
            }
          }
        }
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
              revision,
              ...(options?.autoInline ? { autoInline: true } : {})
            },
            undefined,
            { signal }
          )
          signal.throwIfAborted()
          if (!res.ok) throw toResourceError(res.error)
          const part = res.value
          if (part.size > 128 * 1024 * 1024 || (revision && part.revision !== revision))
            throw Error('文件已变化，请重新打开')
          revision = part.revision
          const bytes = decodeBase64(part.data)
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
  }, [sessionId, turnId, host])
}
