import { acquireMediaUrl, releaseMediaUrl } from './media-url.js'
import {
  WORKBENCH_SAVE_LIMIT,
  canOpenResource,
  classifyResourcePath,
  formatResourceLineLabel,
  isAudioResource,
  isImageResource,
  isLoopbackUrl,
  isPdfResource,
  isVideoResource,
  parseResourceRef,
  type ResourceLineRange,
  type ResourceMediaKind
} from '@harbor/contracts'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import {
  Badge,
  ChevronLeftIcon,
  CopyButton,
  DownloadIcon,
  FileTextIcon,
  MaximizeIcon,
  MinimizeIcon,
  Modal,
  SegmentedControl,
  useI18n,
  useOverlayHistory,
  useT
} from '../../design-system/index.js'
import {
  detectSyntaxLanguage,
  highlightCodeLines,
  type HighlightedCodeLine
} from './syntax-highlight.js'

export type LoadLocalImageFn = (localPath: string, signal: AbortSignal) => Promise<string | null>

export interface ResourceProbeSeed {
  readonly size: number
  readonly mime: string
  readonly name: string
  readonly kind?: ResourceMediaKind
  readonly revision: string
  readonly initialChunk?: Uint8Array<ArrayBuffer>
}

export interface ResourceReader {
  readonly forward: boolean
  readonly localAction?: (path: string, action: 'open' | 'reveal', parent?: string) => Promise<void>
  readonly probe?: (path: string, signal: AbortSignal, parent?: string) => Promise<ResourceProbeSeed>
  readonly load: (
    path: string,
    signal: AbortSignal,
    parent?: string,
    onProgress?: (loaded: number, total: number) => void,
    seed?: ResourceProbeSeed,
    options?: { readonly autoInline?: boolean }
  ) => Promise<{ blob: Blob; name: string; kind?: ResourceMediaKind }>
}

export type PreviewTarget =
  | {
      readonly source: 'resource'
      readonly path: string
      readonly displayName?: string
      readonly lineRange?: ResourceLineRange
      readonly parentFile?: string
      readonly reader?: ResourceReader
      readonly getReader?: () => ResourceReader | undefined
      readonly directUrl?: string
      readonly resolveLocalImageUrl?: (localPath: string) => string | null
      readonly loadLocalImageUrl?: LoadLocalImageFn
      readonly actionsOnly?: boolean
    }
  | {
      readonly source: 'attachment'
      readonly name: string
      readonly mimeType: string
      readonly size: number
      readonly blob?: Blob
      readonly loadBlob?: (
        signal: AbortSignal
      ) => Promise<{ readonly blob: Blob; readonly filename?: string }>
    }

export interface PreviewController {
  readonly isInsideLightbox: boolean
  readonly openPreview: (target: PreviewTarget) => void
  readonly pushPreview: (target: PreviewTarget) => void
  readonly closePreview: () => void
  readonly notifyReaderUpdated: () => void
}

export const PreviewControllerContext = createContext<PreviewController | null>(null)

export function usePreviewController(): PreviewController | null {
  return useContext(PreviewControllerContext)
}

export const MAX_INLINE_TEXT_BYTES = 2 * 1024 * 1024
export const MAX_INLINE_PDF_BYTES = 32 * 1024 * 1024

type ResolvedPreviewMedia =
  | 'web'
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'markdown'
  | 'code'
  | 'binary'

const ISOLATED_PREVIEW_CSP =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'\">"

export function formatPreviewBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

export function canInlinePreviewPdf(): boolean {
  // The embedded workbench cannot open a blob: frame, even with a desktop PDF viewer.
  if (typeof window !== 'undefined' && window.__harborSession) return false
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent ?? ''
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return false
    const navWithPdf = navigator as Navigator & { pdfViewerEnabled?: unknown }
    if (typeof navWithPdf.pdfViewerEnabled === 'boolean') {
      return navWithPdf.pdfViewerEnabled
    }
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 760px) and (pointer: coarse)').matches
  ) {
    return false
  }
  return true
}

export function resolvePreviewMedia(
  fileNameOrPath: string,
  mimeType = '',
  explicitKind?: ResourceMediaKind
): ResolvedPreviewMedia {
  if (isLoopbackUrl(fileNameOrPath)) return 'web'
  const cleanName = parseResourceRef(fileNameOrPath).path
  const lowerMime = mimeType.toLowerCase()
  if (explicitKind === 'image' || lowerMime.startsWith('image/') || isImageResource(cleanName)) {
    return 'image'
  }
  if (explicitKind === 'video' || lowerMime.startsWith('video/') || isVideoResource(cleanName)) {
    return 'video'
  }
  if (explicitKind === 'audio' || lowerMime.startsWith('audio/') || isAudioResource(cleanName)) {
    return 'audio'
  }
  if (explicitKind === 'pdf' || lowerMime === 'application/pdf' || isPdfResource(cleanName)) {
    return 'pdf'
  }
  if (/\.(?:md|markdown)$/i.test(cleanName) || lowerMime === 'text/markdown') {
    return 'markdown'
  }
  if (
    explicitKind === 'text' ||
    lowerMime.startsWith('text/') ||
    /(?:json|javascript|typescript|xml|yaml|toml|sql|x-sh|x-python|x-rust|x-go|x-c|x-java)/i.test(lowerMime) ||
    classifyResourcePath(cleanName)?.kind === 'text'
  ) {
    return 'code'
  }
  return 'binary'
}

export function shouldInlineFetchMedia(media: ResolvedPreviewMedia, size: number): boolean {
  switch (media) {
    case 'web':
    case 'image':
    case 'video':
    case 'audio':
      return size <= 128 * 1024 * 1024
    case 'pdf':
      return size <= MAX_INLINE_PDF_BYTES && canInlinePreviewPdf()
    case 'markdown':
    case 'code':
      return size <= MAX_INLINE_TEXT_BYTES
    case 'binary':
      return false
  }
}

export function readResourceErrorMeta(
  error: unknown,
  fallback: string
): {
  readonly message: string
  readonly code?: string
} {
  if (error instanceof Error) {
    const meta = error as Error & { code?: unknown }
    return {
      message: error.message || fallback,
      code: typeof meta.code === 'string' ? meta.code : undefined
    }
  }
  return { message: fallback }
}

export function isOpenableImageLink(url: string | null | undefined, pathLabel: string): url is string {
  if (!url || (typeof window !== 'undefined' && window.__harborSession)) return false
  // Same-origin blob: URLs do not inherit /api/local-image HTTP CSP headers; never open SVG blobs as top-level documents.
  if (url.startsWith('blob:') && pathLabel.trim().toLowerCase().endsWith('.svg')) {
    return false
  }
  return true
}

export function FileActions({
  path,
  parentFile,
  reader
}: {
  readonly path: string
  readonly parentFile?: string
  readonly reader?: ResourceReader
}) {
  const { locale } = useI18n()
  const zh = locale === 'zh'
  const [busy, setBusy] = useState(false)
  const [errorMessage, setErrorMessage] = useState('')
  const cleanPath = parseResourceRef(path).path
  const local = !reader?.forward && reader?.localAction

  useEffect(() => {
    setErrorMessage('')
  }, [cleanPath, parentFile])

  async function run(action: 'open' | 'reveal') {
    if (!local || busy) return
    setErrorMessage('')
    setBusy(true)
    try {
      await local(cleanPath, action, parentFile)
    } catch (e) {
      const fallback = zh
        ? '无法打开原文件，请检查文件是否存在、磁盘挂载和系统权限。'
        : 'Check the original file, mounted volume and file permissions.'
      setErrorMessage(readResourceErrorMeta(e, fallback).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="hb-md__actions">
      <CopyButton text={cleanPath} label={zh ? '复制路径' : 'Copy path'} size="sm" />
      {local && (
        <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={() => void run('reveal')}>
          {zh ? '在访达中显示' : 'Show in Finder'}
        </v-button>
      )}
      {local && canOpenResource(cleanPath) && (
        <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={() => void run('open')}>
          {zh ? '用默认应用打开' : 'Open with default app'}
        </v-button>
      )}
      {errorMessage && <small role="alert">{errorMessage}</small>}
    </div>
  )
}

function CodePreviewView({
  content,
  fileName,
  lineRange,
  wrapLines
}: {
  readonly content: string
  readonly fileName: string
  readonly lineRange?: ResourceLineRange
  readonly wrapLines: boolean
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const language = useMemo(
    () => detectSyntaxLanguage(fileName, content.slice(0, 256)),
    [fileName, content]
  )
  const lines = useMemo<readonly HighlightedCodeLine[]>(
    () => highlightCodeLines(content, language),
    [content, language]
  )
  const targetStart = lineRange?.startLine
  const targetEnd = lineRange ? (lineRange.endLine ?? lineRange.startLine) : undefined

  useEffect(() => {
    if (!targetStart || !viewportRef.current) return
    const row = viewportRef.current.querySelector<HTMLElement>(`[data-line="${targetStart}"]`)
    if (!row) return
    if (typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'center' })
    }
  }, [targetStart, targetEnd, lines.length])

  return (
    <div
      ref={viewportRef}
      className={`hb-preview__code-viewport hb-md__source${wrapLines ? ' hb-preview__code-viewport--wrap' : ''}`}
      data-syntax-lang={language}
    >
      <div className="hb-preview__code-table" role="table" aria-label={fileName}>
        {lines.map((line) => {
          const isTarget =
            targetStart !== undefined &&
            targetEnd !== undefined &&
            line.lineNumber >= targetStart &&
            line.lineNumber <= targetEnd
          const rowClasses = [
            'hb-preview__code-row',
            line.diffKind !== 'normal' ? `hb-preview__code-row--diff-${line.diffKind}` : '',
            isTarget ? 'hb-preview__code-row--target' : ''
          ]
            .filter(Boolean)
            .join(' ')
          return (
            <div
              key={line.lineNumber}
              role="row"
              data-line={line.lineNumber}
              data-highlighted={isTarget ? 'true' : undefined}
              className={rowClasses}
            >
              <span role="cell" className="hb-preview__line-num hb-tabular" aria-hidden="true">
                {line.lineNumber}
              </span>
              <span role="cell" className="hb-preview__line-code">
                {line.tokens.length === 0 ? (
                  '\n'
                ) : (
                  line.tokens.map((tok, idx) =>
                    tok.kind === 'plain' ? (
                      tok.text
                    ) : (
                      <span key={idx} className={`hb-syn--${tok.kind}`}>
                        {tok.text}
                      </span>
                    )
                  )
                )}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

interface LoadedPreviewData {
  readonly blob?: Blob
  readonly name: string
  readonly mime: string
  readonly size: number
  readonly media: ResolvedPreviewMedia
  readonly url?: string
  readonly textContent?: string
  readonly metaOnly: boolean
  readonly probeSeed?: ResourceProbeSeed
}

export interface PreviewLightboxHostProps {
  readonly active?: boolean
  readonly renderMarkdown?: (props: {
    readonly content: string
    readonly parentFile?: string
    readonly reader?: ResourceReader
    readonly resolveLocalImageUrl?: (localPath: string) => string | null
    readonly loadLocalImageUrl?: LoadLocalImageFn
  }) => ReactNode
  readonly children: ReactNode
}

export function PreviewLightboxHost({
  active = true,
  renderMarkdown,
  children
}: PreviewLightboxHostProps) {
  const t = useT()
  const { locale } = useI18n()
  const zh = locale === 'zh'
  const l = (zhText: string, enText: string) => (zh ? zhText : enText)

  const [stack, setStack] = useState<readonly PreviewTarget[]>([])
  const [maximized, setMaximized] = useState(false)
  const [mdMode, setMdMode] = useState<'rendered' | 'source'>('rendered')
  const [wrapLines, setWrapLines] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState<{ readonly loaded: number; readonly total: number } | null>(null)
  const [loadError, setLoadError] = useState<{
    readonly message: string
    readonly code?: string
  } | null>(null)
  const [mediaDecodeFailed, setMediaDecodeFailed] = useState(false)
  const [data, setData] = useState<LoadedPreviewData | null>(null)
  const [downloading, setDownloading] = useState(false)
  const [downloadProgress, setDownloadProgress] = useState<{
    readonly loaded: number
    readonly total: number
  } | null>(null)
  const [, setReaderRevision] = useState(0)

  const mountedRef = useRef(true)
  const downloadAbortRef = useRef<AbortController | null>(null)
  const stackLenRef = useRef(0)
  stackLenRef.current = stack.length

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      downloadAbortRef.current?.abort()
    }
  }, [])

  const closePreview = useCallback(() => {
    downloadAbortRef.current?.abort()
    downloadAbortRef.current = null
    setDownloading(false)
    setDownloadProgress(null)
    setStack([])
    setMaximized(false)
  }, [])

  // Auto-close and release resources immediately when owning session/view becomes inactive.
  useEffect(() => {
    if (!active && stack.length > 0) {
      closePreview()
    }
  }, [active, stack.length, closePreview])

  const openPreview = useCallback((target: PreviewTarget) => {
    downloadAbortRef.current?.abort()
    setDownloading(false)
    setDownloadProgress(null)
    setAttempt(0)
    setMdMode(target.source === 'resource' && target.lineRange ? 'source' : 'rendered')
    setStack([target])
  }, [])

  const pushPreview = useCallback((target: PreviewTarget) => {
    downloadAbortRef.current?.abort()
    setDownloading(false)
    setDownloadProgress(null)
    setAttempt(0)
    setMdMode(target.source === 'resource' && target.lineRange ? 'source' : 'rendered')
    setStack((prev) => [...prev, target])
  }, [])

  const popPreview = useCallback(() => {
    downloadAbortRef.current?.abort()
    setDownloading(false)
    setDownloadProgress(null)
    setAttempt(0)
    setStack((prev) => {
      if (prev.length <= 1) return []
      const next = prev.slice(0, -1)
      const top = next[next.length - 1]
      setMdMode(top?.source === 'resource' && top.lineRange ? 'source' : 'rendered')
      return next
    })
  }, [])

  const isOpen = active && stack.length > 0

  useOverlayHistory(isOpen, () => {
    if (stackLenRef.current > 1) {
      popPreview()
      return false
    }
    closePreview()
    return true
  })

  const notifyReaderUpdated = useCallback(() => {
    if (stackLenRef.current > 0) {
      setReaderRevision((n) => n + 1)
    }
  }, [])

  const rootController = useMemo<PreviewController>(
    () => ({
      isInsideLightbox: false,
      openPreview,
      pushPreview,
      closePreview,
      notifyReaderUpdated
    }),
    [openPreview, pushPreview, closePreview, notifyReaderUpdated]
  )

  const nestedController = useMemo<PreviewController>(
    () => ({
      isInsideLightbox: true,
      openPreview: pushPreview,
      pushPreview,
      closePreview,
      notifyReaderUpdated
    }),
    [pushPreview, closePreview, notifyReaderUpdated]
  )

  const current = isOpen ? stack[stack.length - 1] : undefined
  const activeReader =
    current?.source === 'resource'
      ? (current.getReader ? current.getReader() : current.reader)
      : undefined
  const actionsOnly = current?.source === 'resource' && Boolean(current.actionsOnly)

  const switchOutOfActionsOnly = () => {
    if (!current || current.source !== 'resource') return
    setStack((prev) => {
      if (prev.length === 0) return prev
      return [...prev.slice(0, -1), { ...current, actionsOnly: false }]
    })
  }

  useEffect(() => {
    if (!current || actionsOnly) {
      setLoading(false)
      setProgress(null)
      setLoadError(null)
      setMediaDecodeFailed(false)
      setData(null)
      return
    }

    const controller = new AbortController()
    const { signal } = controller
    const ownedObjectUrls: string[] = []
    const trackBlobUrl = (blob: Blob): string => {
      const u = acquireMediaUrl(blob)
      ownedObjectUrls.push(u)
      return u
    }

    setLoading(true)
    setProgress(null)
    setLoadError(null)
    setMediaDecodeFailed(false)
    setData(null)

    const loadCurrent = async () => {
      if (current.source === 'attachment') {
        const media = resolvePreviewMedia(current.name, current.mimeType)
        const inline = shouldInlineFetchMedia(media, current.size)
        if (!inline && !current.blob) {
          if (signal.aborted || !mountedRef.current) return
          setData({
            name: current.name,
            mime: current.mimeType || 'application/octet-stream',
            size: current.size,
            media,
            metaOnly: true
          })
          setLoading(false)
          return
        }

        let blob = current.blob
        let resolvedName = current.name
        if (!blob) {
          if (!current.loadBlob) throw Error(l('附件暂不可用', 'Attachment unavailable'))
          const fetched = await current.loadBlob(signal)
          if (signal.aborted) return
          blob = fetched.blob
          if (fetched.filename) resolvedName = fetched.filename
        }

        const effectiveSize = blob.size || current.size
        const effectiveMime = blob.type || current.mimeType || 'application/octet-stream'
        const resolvedMedia = resolvePreviewMedia(resolvedName, effectiveMime)
        const url = trackBlobUrl(blob)
        if (!shouldInlineFetchMedia(resolvedMedia, effectiveSize)) {
          if (signal.aborted || !mountedRef.current) return
          setData({
            blob,
            name: resolvedName,
            mime: effectiveMime,
            size: effectiveSize,
            media: resolvedMedia,
            url,
            metaOnly: true
          })
          setLoading(false)
          return
        }

        const textContent =
          resolvedMedia === 'markdown' || resolvedMedia === 'code' ? await blob.text() : undefined
        if (signal.aborted || !mountedRef.current) return
        setData({
          blob,
          name: resolvedName,
          mime: effectiveMime,
          size: effectiveSize,
          media: resolvedMedia,
          url,
          textContent,
          metaOnly: false
        })
        setLoading(false)
        return
      }

      // source === 'resource'
      const cleanPath = parseResourceRef(current.path).path
      const reader = current.getReader ? current.getReader() : current.reader
      const web = isLoopbackUrl(cleanPath)

      if (current.directUrl && (/^(?:data:image\/|blob:)/i.test(current.directUrl) || (!reader && !window.__harborSession))) {
        if (signal.aborted || !mountedRef.current) return
        setData({
          name: current.displayName || cleanPath.split('/').pop() || 'image',
          mime: 'image/*',
          size: 0,
          media: 'image',
          url: current.directUrl,
          metaOnly: false
        })
        setLoading(false)
        return
      }

      if (!reader) {
        const syncUrl = current.resolveLocalImageUrl?.(cleanPath) ?? null
        if (syncUrl) {
          if (signal.aborted || !mountedRef.current) return
          setData({
            name: current.displayName || cleanPath.split('/').pop() || 'image',
            mime: 'image/*',
            size: 0,
            media: 'image',
            url: syncUrl,
            metaOnly: false
          })
          setLoading(false)
          return
        }
        if (current.loadLocalImageUrl) {
          const asyncUrl = await current.loadLocalImageUrl(cleanPath, signal)
          if (signal.aborted) {
            if (asyncUrl?.startsWith('blob:')) releaseMediaUrl(asyncUrl)
            return
          }
          if (!asyncUrl) throw Error(l('无法读取图片', 'Unable to load image'))
          if (asyncUrl.startsWith('blob:')) ownedObjectUrls.push(asyncUrl)
          if (!mountedRef.current) return
          setData({
            name: current.displayName || cleanPath.split('/').pop() || 'image',
            mime: 'image/*',
            size: 0,
            media: 'image',
            url: asyncUrl,
            metaOnly: false
          })
          setLoading(false)
          return
        }
        throw Error(l('无法读取文件', 'File unavailable'))
      }

      if (web) {
        const loaded = await reader.load(cleanPath, signal, current.parentFile, (loadedBytes, total) => {
          if (!signal.aborted && mountedRef.current) setProgress({ loaded: loadedBytes, total })
        })
        const html = await loaded.blob.text()
        if (signal.aborted || !mountedRef.current) return
        setData({
          name: loaded.name || 'preview.html',
          mime: loaded.blob.type || 'text/html',
          size: loaded.blob.size,
          media: 'web',
          textContent: html,
          metaOnly: false
        })
        setLoading(false)
        return
      }

      try {
        let seed: ResourceProbeSeed | undefined
        if (reader.probe) {
          seed = await reader.probe(cleanPath, signal, current.parentFile)
          if (signal.aborted || !mountedRef.current) return
          const probedMedia = resolvePreviewMedia(seed.name || cleanPath, seed.mime, seed.kind)
          if (!shouldInlineFetchMedia(probedMedia, seed.size)) {
            setData({
              name: seed.name || cleanPath.split('/').pop() || cleanPath,
              mime: seed.mime,
              size: seed.size,
              media: probedMedia,
              metaOnly: true,
              probeSeed: seed
            })
            setLoading(false)
            return
          }
        }

        const loaded = await reader.load(
          cleanPath,
          signal,
          current.parentFile,
          (loadedBytes, total) => {
            if (!signal.aborted && mountedRef.current) setProgress({ loaded: loadedBytes, total })
          },
          seed
        )
        if (signal.aborted) return
        const effectiveName = loaded.name || cleanPath.split('/').pop() || cleanPath
        const effectiveMime = loaded.blob.type || seed?.mime || 'application/octet-stream'
        const media = resolvePreviewMedia(effectiveName, effectiveMime, loaded.kind ?? seed?.kind)
        const url = trackBlobUrl(loaded.blob)

        if (!shouldInlineFetchMedia(media, loaded.blob.size)) {
          if (signal.aborted || !mountedRef.current) return
          setData({
            blob: loaded.blob,
            name: effectiveName,
            mime: effectiveMime,
            size: loaded.blob.size,
            media,
            url,
            metaOnly: true
          })
          setLoading(false)
          return
        }

        const textContent =
          media === 'markdown' || media === 'code' ? await loaded.blob.text() : undefined
        if (signal.aborted || !mountedRef.current) return
        setData({
          blob: loaded.blob,
          name: effectiveName,
          mime: effectiveMime,
          size: loaded.blob.size,
          media,
          url,
          textContent,
          metaOnly: false
        })
        setLoading(false)
      } catch (err) {
        const errCode = (err as { code?: string })?.code
        const isSecurityBlock =
          errCode === 'OUTSIDE_WORKSPACE' ||
          errCode === 'SENSITIVE_FILE' ||
          errCode === 'UNREFERENCED' ||
          errCode === 'SYMLINK_ESCAPE'
        if (
          !isSecurityBlock &&
          !signal.aborted &&
          !reader.forward &&
          cleanPath.startsWith('/') &&
          isImageResource(cleanPath) &&
          current.loadLocalImageUrl
        ) {
          const fallbackUrl = await current.loadLocalImageUrl(cleanPath, signal)
          if (signal.aborted) {
            if (fallbackUrl?.startsWith('blob:')) releaseMediaUrl(fallbackUrl)
            return
          }
          if (fallbackUrl) {
            if (fallbackUrl.startsWith('blob:')) ownedObjectUrls.push(fallbackUrl)
            if (mountedRef.current) {
              setData({
                name: current.displayName || cleanPath.split('/').pop() || 'image',
                mime: 'image/*',
                size: 0,
                media: 'image',
                url: fallbackUrl,
                metaOnly: false
              })
              setLoading(false)
            }
            return
          }
        }
        throw err
      }
    }

    void loadCurrent().catch((e) => {
      if (!signal.aborted && mountedRef.current) {
        setLoadError(readResourceErrorMeta(e, l('无法读取文件', 'File unavailable')))
        setLoading(false)
      }
    })

    return () => {
      controller.abort()
      for (const u of ownedObjectUrls) {
        if (u.startsWith('blob:')) releaseMediaUrl(u)
      }
    }
  }, [current, actionsOnly, attempt])

  const saveLimitMiB = WORKBENCH_SAVE_LIMIT / 1024 / 1024
  const saveLimitHint = l(
    `代理入口最多保存 ${saveLimitMiB} MiB，请在来源主机上获取文件。`,
    `This gateway can save up to ${saveLimitMiB} MiB. Retrieve the file on the source host.`
  )
  const exceedsSaveLimit = typeof window !== 'undefined' && !!window.__harborSession && !!data && data.size > WORKBENCH_SAVE_LIMIT

  const triggerDownloadOnDemand = async () => {
    if (!current || downloading) return
    const controller = new AbortController()
    downloadAbortRef.current = controller
    setDownloading(true)
    setDownloadProgress(null)
    try {
      let blob: Blob
      let downloadName: string
      if (data?.blob) {
        blob = data.blob
        downloadName = data.name
      } else if (current.source === 'attachment') {
        if (current.blob) {
          blob = current.blob
          downloadName = current.name
        } else if (current.loadBlob) {
          const res = await current.loadBlob(controller.signal)
          blob = res.blob
          downloadName = res.filename || current.name
        } else {
          throw Error(l('附件不可用', 'Attachment unavailable'))
        }
      } else {
        const reader = current.getReader ? current.getReader() : current.reader
        if (!reader) throw Error(l('文件不可用', 'File unavailable'))
        const cleanPath = parseResourceRef(current.path).path
        const res = await reader.load(
          cleanPath,
          controller.signal,
          current.parentFile,
          (loadedBytes, total) => {
            if (!controller.signal.aborted && mountedRef.current) {
              setDownloadProgress({ loaded: loadedBytes, total })
            }
          },
          data?.probeSeed
        )
        blob = res.blob
        downloadName = res.name || cleanPath.split('/').pop() || 'download'
      }
      if (controller.signal.aborted || !mountedRef.current) return
      if (window.__harborSession) {
        if (blob.size > WORKBENCH_SAVE_LIMIT) throw Error(saveLimitHint)
        return window.__harborSession.save(blob, downloadName)
      }
      const href = acquireMediaUrl(blob)
      const anchor = document.createElement('a')
      anchor.href = href
      anchor.download = downloadName
      anchor.click()
      setTimeout(() => releaseMediaUrl(href), 1000)
    } catch (e) {
      if (!controller.signal.aborted && mountedRef.current) {
        setLoadError(readResourceErrorMeta(e, l('下载失败', 'Download failed')))
      }
    } finally {
      if (mountedRef.current && downloadAbortRef.current === controller) {
        downloadAbortRef.current = null
        setDownloading(false)
        setDownloadProgress(null)
      }
    }
  }

  const cleanResourcePath =
    current?.source === 'resource' ? parseResourceRef(current.path).path : undefined
  const isWeb = Boolean(cleanResourcePath && isLoopbackUrl(cleanResourcePath))
  const lineRange = current?.source === 'resource' ? current.lineRange : undefined

  const formatProgressLabel = (p: { readonly loaded: number; readonly total: number } | null) =>
    p && p.total > 0
      ? ` ${(p.loaded / 1024 / 1024).toFixed(1)} / ${(p.total / 1024 / 1024).toFixed(1)} MiB (${Math.min(
          100,
          Math.round((p.loaded / p.total) * 100)
        )}%)`
      : ''

  const resolvedTitleName = !current
    ? ''
    : actionsOnly
      ? l('文件操作', 'File actions')
      : isWeb
        ? l('原设备网页预览', 'Preview on source host')
        : current.source === 'attachment'
          ? data?.name || current.name
          : data?.name || current.displayName || cleanResourcePath?.split('/').pop() || cleanResourcePath || ''

  const displaySize =
    !actionsOnly && !isWeb
      ? data && data.size > 0
        ? data.size
        : current?.source === 'attachment' && current.size > 0
          ? current.size
          : undefined
      : undefined

  const subtitleText = !current
    ? undefined
    : current.source === 'resource'
      ? cleanResourcePath
      : current.mimeType
        ? `${current.mimeType} · ${formatPreviewBytes(current.size)}`
        : formatPreviewBytes(current.size)

  const embeddedWeb = data?.media === 'web' && !!window.__harborSession
  const showSourceToggle = !actionsOnly && data?.textContent !== undefined && (data.media === 'markdown' || embeddedWeb)
  const showCodeToolbar =
    !actionsOnly &&
    data?.textContent !== undefined &&
    (data.media === 'code' || (showSourceToggle && mdMode === 'source'))

  return (
    <PreviewControllerContext.Provider value={rootController}>
      {children}
      {isOpen && current ? (
        <Modal
          open
          size="xl"
          maximized={maximized}
          className="hb-preview-modal"
          onClose={closePreview}
          headerLeading={
            stack.length > 1 ? (
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm hb-preview__back-btn"
                size="sm"
                aria-label={l('返回上一文件', 'Back to previous file')}
                onClick={popPreview}
              >
                <ChevronLeftIcon size={15} aria-hidden />
                <span>{l('返回', 'Back')}</span>
              </v-button>
            ) : undefined
          }
          title={
            <span className="hb-preview__title-row">
              <span className="hb-preview__title-text">{resolvedTitleName}</span>
              {lineRange ? <Badge variant="neutral">{formatResourceLineLabel(lineRange)}</Badge> : null}
              {displaySize !== undefined ? (
                <span className="hb-preview__title-size hb-tabular">{formatPreviewBytes(displaySize)}</span>
              ) : null}
            </span>
          }
          subtitle={subtitleText}
          headerActions={
            <>
              {showSourceToggle ? (
                <SegmentedControl
                  size="sm"
                  ariaLabel={l('视图模式', 'View mode')}
                  value={mdMode}
                  onChange={setMdMode}
                  options={[
                    { value: 'rendered', label: l('渲染', 'Rendered') },
                    { value: 'source', label: l('源码', 'Source') }
                  ]}
                />
              ) : null}
              {showCodeToolbar && data?.textContent !== undefined ? (
                <>
                  <v-button className={`hb-btn hb-btn--${wrapLines ? 'secondary' : 'ghost'} hb-btn--sm`}
                    size="sm"
                    aria-pressed={String(wrapLines)}
                    onClick={() => setWrapLines((w) => !w)}
                  >
                    {wrapLines ? l('自动折行', 'Wrap') : l('横向滚动', 'No wrap')}
                  </v-button>
                  <CopyButton
                    text={data.textContent}
                    size="sm"
                    variant="ghost"
                    label={l('复制内容', 'Copy')}
                  />
                </>
              ) : null}
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                size="sm"
                aria-label={maximized ? l('还原窗口', 'Restore window') : l('最大化窗口', 'Maximize window')}
                title={maximized ? l('还原窗口', 'Restore window') : l('最大化窗口', 'Maximize window')}
                onClick={() => setMaximized((m) => !m)}
              >
                {maximized ? <MinimizeIcon size={15} aria-hidden /> : <MaximizeIcon size={15} aria-hidden />}
              </v-button>
            </>
          }
          footer={
            <>
              <v-button className="hb-btn hb-btn--ghost hb-btn--md" onClick={closePreview}>
                {l('关闭', 'Close')}
              </v-button>
              {!actionsOnly &&
              data?.media === 'image' &&
              isOpenableImageLink(data.url, cleanResourcePath ?? data.name) ? (
                <a
                  className="hb-btn hb-btn--md"
                  href={data.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t('chat.imageOpenOriginal')}
                </a>
              ) : null}
              {!actionsOnly && !isWeb && exceedsSaveLimit ? (
                <span role="status">{saveLimitHint}</span>
              ) : !actionsOnly && !isWeb && data?.url && !window.__harborSession ? (
                <a
                  className="hb-btn hb-btn--md hb-btn--primary"
                  download={data.name}
                  href={data.url}
                >
                  <DownloadIcon size={14} aria-hidden />
                  <span>{l('下载文件', 'Download')}</span>
                </a>
              ) : !actionsOnly && !isWeb && (data?.metaOnly || (window.__harborSession && data?.blob)) ? (
                <v-button className="hb-btn hb-btn--primary hb-btn--md"
                  disabled={downloading}
                  onClick={() => void triggerDownloadOnDemand()}
                >
                  <DownloadIcon size={14} aria-hidden />
                  <span>
                    {downloading
                      ? `${l('正在下载…', 'Downloading…')}${formatProgressLabel(downloadProgress)}`
                      : l('下载文件', 'Download')}
                  </span>
                </v-button>
              ) : null}
            </>
          }
        >
          {current.source === 'resource' && !isWeb && cleanResourcePath ? (
            <FileActions
              path={cleanResourcePath}
              parentFile={current.parentFile}
              reader={activeReader}
            />
          ) : null}

          {actionsOnly ? (
            <div className="hb-preview__actions-only">
              <v-button className="hb-btn hb-btn--secondary hb-btn--md" onClick={switchOutOfActionsOnly}>
                {l('预览和下载', 'Preview and download')}
              </v-button>
            </div>
          ) : loadError ? (
            <div className="hb-preview__error">
              <p role="alert">{loadError.message}</p>
              <div className="hb-md__error-actions">
                <v-button className="hb-btn hb-btn--secondary hb-btn--md" onClick={() => setAttempt((n) => n + 1)}>
                  {t('workbench.retry')}
                </v-button>
              </div>
            </div>
          ) : loading || !data ? (
            <p className="hb-preview__loading" role="status">
              {l('正在从原设备读取…', 'Loading from source…')}
              {formatProgressLabel(progress)}
            </p>
          ) : data.media === 'web' && !(embeddedWeb && mdMode === 'source') ? (
            <div className="hb-preview__web-stage">
              <iframe
                title={cleanResourcePath || data.name}
                className="hb-md__page hb-preview__iframe"
                referrerPolicy="no-referrer"
                sandbox="allow-scripts"
                srcDoc={ISOLATED_PREVIEW_CSP + (data.textContent ?? '')}
              />
              <small className="hb-preview__hint">
                {embeddedWeb ? l(
                  '代理入口仅显示静态页面。若页面依赖脚本，可切换到源码。',
                  'Static preview only. Switch to Source if the page requires scripts.'
                ) : l(
                  '隔离预览，登录、外部接口或实时连接可能不可用。',
                  'Isolated preview. Login, external APIs or live connections may be unavailable.'
                )}
              </small>
            </div>
          ) : data.metaOnly ? (
            <div className="hb-preview__info-card" data-preview-card="info">
              <div className="hb-preview__info-icon" aria-hidden="true">
                <FileTextIcon size={24} />
              </div>
              <div className="hb-preview__info-body">
                <strong className="hb-preview__info-name">{data.name}</strong>
                <div className="hb-preview__info-meta hb-tabular">
                  <span>{formatPreviewBytes(data.size)}</span>
                  <span>·</span>
                  <span>{data.mime}</span>
                </div>
                <p className="hb-preview__info-desc">
                  {exceedsSaveLimit ? l('文件超过代理保存上限。', 'File exceeds the gateway save limit.') : data.media === 'code' || data.media === 'markdown'
                    ? l(
                        '文本超过 2 MiB 内联预览上限，已跳过正文传输；可点击下方按钮按需下载或使用本机应用打开。',
                        'Text exceeds the 2 MiB inline preview limit. Download on demand or open locally.'
                      )
                    : data.media === 'pdf'
                      ? l(
                          '当前环境或文件体积暂不内联渲染 PDF，可按需下载后查看或用默认应用打开。',
                          'Inline PDF preview is unavailable here. Download on demand or open with default app.'
                        )
                      : l('暂不支持内联预览，可下载后查看', 'Download to view this file')}
                </p>
              </div>
            </div>
          ) : data.media === 'image' && data.url ? (
            mediaDecodeFailed ? (
              <p role="status">
                {t('chat.imagePreviewError', { path: cleanResourcePath ?? data.name })}
              </p>
            ) : (
              <div className="hb-md__lightbox-stage hb-preview__img-stage">
                <img
                  src={data.url}
                  alt={data.name}
                  className="hb-md__lightbox-img hb-chat__preview"
                  onError={() => setMediaDecodeFailed(true)}
                />
              </div>
            )
          ) : data.media === 'video' && data.url ? (
            mediaDecodeFailed ? (
              <p role="status">
                {l(
                  '当前浏览器暂无法直接播放该视频，请下载后查看或使用默认应用打开。',
                  'Your browser cannot play this video directly. Download it or open with the default app.'
                )}{' '}
                · {data.name} · {formatPreviewBytes(data.size)}
              </p>
            ) : (
              <div className="hb-md__video-stage hb-preview__video-stage">
                <video
                  className="hb-md__video"
                  src={data.url}
                  controls
                  playsInline
                  preload="metadata"
                  onError={() => setMediaDecodeFailed(true)}
                />
              </div>
            )
          ) : data.media === 'audio' && data.url ? (
            mediaDecodeFailed ? (
              <p role="status">
                {l(
                  '当前浏览器暂无法直接播放该音频，请下载后查看或使用默认应用打开。',
                  'Your browser cannot play this audio directly. Download it or open with the default app.'
                )}{' '}
                · {data.name} · {formatPreviewBytes(data.size)}
              </p>
            ) : (
              <div className="hb-preview__audio-stage">
                <audio
                  className="hb-preview__audio"
                  src={data.url}
                  controls
                  preload="metadata"
                  onError={() => setMediaDecodeFailed(true)}
                />
              </div>
            )
          ) : data.media === 'pdf' && data.url ? (
            <div className="hb-preview__pdf-stage">
              <iframe
                title={data.name}
                src={data.url}
                className="hb-preview__pdf"
              />
            </div>
          ) : data.media === 'markdown' && data.textContent !== undefined ? (
            mdMode === 'rendered' && renderMarkdown ? (
              <PreviewControllerContext.Provider value={nestedController}>
                <div className="hb-preview__markdown-stage">
                  {renderMarkdown({
                    content: data.textContent,
                    parentFile: cleanResourcePath,
                    reader: activeReader,
                    resolveLocalImageUrl:
                      current.source === 'resource' ? current.resolveLocalImageUrl : undefined,
                    loadLocalImageUrl:
                      current.source === 'resource' ? current.loadLocalImageUrl : undefined
                  })}
                </div>
              </PreviewControllerContext.Provider>
            ) : (
              <CodePreviewView
                content={data.textContent}
                fileName={data.name}
                lineRange={lineRange}
                wrapLines={wrapLines}
              />
            )
          ) : data.textContent !== undefined ? (
            <CodePreviewView
              content={data.textContent}
              fileName={data.name}
              lineRange={lineRange}
              wrapLines={wrapLines}
            />
          ) : (
            <p>
              {l('暂不支持内联预览，可下载后查看', 'Download to view this file')} · {data.name} ·{' '}
              {formatPreviewBytes(data.size)}
            </p>
          )}
        </Modal>
      ) : null}
    </PreviewControllerContext.Provider>
  )
}
