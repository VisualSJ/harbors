import { useCallback, useEffect, useMemo, useState, type ComponentPropsWithoutRef } from 'react'
import { useT } from '../../design-system/index.js'
import type { ResourceReader } from './PreviewLightbox.js'
import { acquireMediaUrl, releaseMediaUrl } from './media-url.js'

export type MediaResource =
  | Blob
  | { reader: ResourceReader; path: string; parentFile?: string }
  | ((signal: AbortSignal) => Promise<Blob>)

export function useResource(resource?: MediaResource) {
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt(n => n + 1), [])
  const isFile = resource !== undefined && typeof resource === 'object' && 'reader' in resource
  const { reader, path, parentFile } = isFile ? resource : {}
  const source = isFile ? undefined : resource
  const request = useMemo(() => {
    if (reader && path !== undefined) {
      return async (signal: AbortSignal) =>
        (await reader.load(path, signal, parentFile, undefined, undefined, { autoInline: true })).blob
    }
    return source
  }, [reader, path, parentFile, source])
  const [state, setState] = useState<{
    request: typeof request
    attempt: number
    blob?: Blob
    url?: string
    error?: Error
  }>()
  useEffect(() => {
    if (!request) {
      setState(undefined)
      return
    }
    const controller = new AbortController()
    let url: string | undefined
    async function load(input: NonNullable<typeof request>) {
      try {
        const blob = typeof input === 'function' ? await input(controller.signal) : input
        if (controller.signal.aborted) return
        url = acquireMediaUrl(blob)
        setState({ request: input, attempt, blob, url })
      } catch (error) {
        if (!controller.signal.aborted) {
          setState({ request: input, attempt, error: error instanceof Error ? error : Error(String(error)) })
        }
      }
    }
    void load(request)
    return () => {
      controller.abort()
      if (url) releaseMediaUrl(url)
    }
  }, [request, attempt])
  const current = state && state.request === request && state.attempt === attempt ? state : undefined
  return { blob: current?.blob, url: current?.url, loading: !!request && !current, error: current?.error, retry }
}

type Props<T extends 'img' | 'video' | 'audio'> =
  Omit<ComponentPropsWithoutRef<T>, 'src' | 'srcSet' | 'children' | 'resource'> & { resource: MediaResource }

function useMedia(resource: MediaResource) {
  const t = useT()
  const { url, error, retry } = useResource(resource)
  const [failed, setFailed] = useState<string>()
  if (error || (url && failed === url)) {
    return { fallback: <v-button type="button" onClick={() => { setFailed(undefined); retry() }}>{t('workbench.retry')}</v-button> }
  }
  if (!url) return { fallback: <span role="status" aria-busy="true">…</span> }
  return { url, fail: () => setFailed(url) }
}

export function ResourceImage({ resource, onError, ...props }: Props<'img'>) {
  const media = useMedia(resource)
  return media.fallback ?? <img {...props} src={media.url} onError={e => { media.fail?.(); onError?.(e) }} />
}

export function ResourceVideo({ resource, onError, ...props }: Props<'video'>) {
  const media = useMedia(resource)
  return media.fallback ?? <video controls playsInline {...props} src={media.url} onError={e => { media.fail?.(); onError?.(e) }} />
}

export function ResourceAudio({ resource, onError, ...props }: Props<'audio'>) {
  const media = useMedia(resource)
  return media.fallback ?? <audio controls {...props} src={media.url} onError={e => { media.fail?.(); onError?.(e) }} />
}
