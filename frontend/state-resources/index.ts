import { resourcesFor } from './internal/resource-store.js'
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
        const store = resourcesFor(client.resourceSignal)
        const inline = !!options?.autoInline
        const key = JSON.stringify([host, sessionId, turnId, parent, path, inline])
        const requestKey = JSON.stringify([key, seed?.revision, !!seed?.initialChunk])
        return store.requests.read(requestKey, signal, async (signal, report) => {
          // A saved probe can outlive authorization. Always ask the source again before reuse.
          const cached = store.peek(key)
          if (cached && !seed?.initialChunk && (!seed || seed.revision === cached.revision)) {
            const check = await verifyMetadata(signal)
            if (!check.ok && check.error.code !== 'INVALID_ARGUMENT') throw toResourceError(check.error)
            if (check.ok && check.value.revision === cached.revision && check.value.size === cached.blob.size &&
                check.value.mime === cached.blob.type && check.value.name === cached.name && check.value.kind === cached.kind) {
              store.remember(key, cached)
              report(cached.blob.size, cached.blob.size)
              return cached
            }
          }
          const file = await readFile(signal, report)
          signal.throwIfAborted()
          if (!seed?.initialChunk && !/^https?:/i.test(path)) store.remember(key, file)
          return file
        }, onProgress)

        async function verifyMetadata(signal: AbortSignal) {
          const check = await client.callHost<Part>(
            host, RPC_METHOD.RESOURCE_READ,
            { sessionId, turnId, path, parent, offset: 0, metaOnly: true, ...(inline ? { autoInline: true } : {}) },
            undefined, { signal }
          )
          signal.throwIfAborted()
          return check
        }

        async function readFile(signal: AbortSignal, report: (loaded: number, total: number) => void) {
          const chunks: BlobPart[] = []
          let offset = 0
          let revision: string | undefined = seed?.revision
          if (seed?.initialChunk && seed.initialChunk.byteLength > 0) {
            chunks.push(seed.initialChunk)
            offset = seed.initialChunk.byteLength
            report(offset, seed.size)
            if (offset === seed.size) {
              return {
                blob: new Blob(chunks, { type: seed.mime }),
                revision: seed.revision,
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
            if (part.size > 128 * 1024 * 1024) throw Error('文件过大，请通过其他方式传输')
            if (revision && part.revision !== revision) {
              // The first read can create a snapshot with its own inode after a metadata-only probe.
              // Revalidate that snapshot before accepting any bytes. Never switch mid-transfer.
              if (offset || !seed || (part.kind !== 'image' && !/\.(md|markdown)$/i.test(path)) ||
                  part.size !== seed.size || part.mime !== seed.mime || part.name !== seed.name || part.kind !== seed.kind)
                throw Error('文件已变化，请重新打开')
              const check = await verifyMetadata(signal)
              if (!check.ok) throw toResourceError(check.error)
              if (check.value.revision !== part.revision || check.value.size !== part.size)
                throw Error('文件已变化，请重新打开')
            }
            revision = part.revision
            const bytes = decodeBase64(part.data)
            chunks.push(bytes)
            offset += bytes.length
            report(offset, part.size)
            if (offset === part.size) {
              return {
                blob: new Blob(chunks, { type: part.mime }),
                revision: part.revision,
                name: part.name,
                kind: part.kind
              }
            }
            if (!bytes.length || offset > part.size) throw Error('文件传输中断')
          }
        }
      }
    }
  }, [sessionId, turnId, host])
}
