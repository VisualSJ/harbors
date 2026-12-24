import {
  isLoopbackUrl,
  matchInlineCodeResource,
  parseResourceRef,
  tokenizePromptResources,
  type ResourceLineRange
} from '@harbor/contracts'
import './markdown.css'
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { Button, CopyButton, useI18n, useT } from '../../design-system/index.js'
import {
  collectPreviewableImages,
  extractExternalImageDomain,
  extractLocalFilePath,
  isAutoRenderableImageSrc,
  isExternalHttpUrl,
  parseMarkdownBlocks,
  type MarkdownBlock,
  type MarkdownInline,
  type PreviewableImageRef
} from './markdown-parser.js'
import {
  FileActions,
  PreviewLightboxHost,
  isOpenableImageLink,
  readResourceErrorMeta,
  usePreviewController,
  type LoadLocalImageFn,
  type PreviewTarget,
  type ResourceReader
} from './PreviewLightbox.js'

export type { LoadLocalImageFn, ResourceReader }

const ImageLoading = createContext(true)
const LocalImageLoader = createContext<LoadLocalImageFn | undefined>(undefined)
const LocalImageResolver = createContext<((localPath: string) => string | null) | undefined>(undefined)
export const ResourceContext = createContext<ResourceReader | undefined>(undefined)
const ParentFile = createContext<string | undefined>(undefined)

export interface MarkdownContentProps {
  readonly resources?: ResourceReader
  readonly parentFile?: string
  readonly loadImages?: boolean
  readonly content: string
  readonly streaming?: boolean
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly loadLocalImageUrl?: LoadLocalImageFn
}

function parentDirOf(filePath: string): string {
  const clean = filePath.replace(/\/+$/, '')
  const idx = clean.lastIndexOf('/')
  return idx > 0 ? clean.slice(0, idx) : ''
}

function useResolvedImageSource(
  rawSrc: string,
  resolveLocalImageUrl?: (localPath: string) => string | null,
  attempt = 0
): {
  readonly url: string | null
  readonly localPath: string | null
  readonly pathLabel: string
  readonly loading: boolean
  readonly failed: boolean
  readonly reason?: string
  readonly errorCode?: string
  readonly suggestedRoot?: string
} {
  const loadLocalImageUrl = useContext(LocalImageLoader)
  const imageLoadingEnabled = useContext(ImageLoading)
  const autoRenderable = isAutoRenderableImageSrc(rawSrc)
  const localPath = autoRenderable ? extractLocalFilePath(rawSrc) : null
  const syncUrl =
    !imageLoadingEnabled || !autoRenderable
      ? null
      : localPath !== null
        ? resolveLocalImageUrl
          ? resolveLocalImageUrl(localPath)
          : null
        : rawSrc
  const pathLabel = localPath ?? rawSrc

  const [asyncState, setAsyncState] = useState<{
    readonly key: string
    readonly url: string | null
    readonly loading: boolean
    readonly failed: boolean
    readonly reason?: string
    readonly errorCode?: string
    readonly suggestedRoot?: string
  }>({ key: '', url: null, loading: false, failed: false })

  useEffect(() => {
    if (!imageLoadingEnabled || localPath === null || syncUrl !== null || !loadLocalImageUrl) {
      return
    }
    const controller = new AbortController()
    let objectUrl: string | null = null
    setAsyncState({ key: localPath, url: null, loading: true, failed: false })
    void loadLocalImageUrl(localPath, controller.signal)
      .then((resolved) => {
        if (controller.signal.aborted) {
          if (resolved && resolved.startsWith('blob:')) {
            URL.revokeObjectURL(resolved)
          }
          return
        }
        objectUrl = resolved
        setAsyncState({
          key: localPath,
          url: resolved,
          loading: false,
          failed: !resolved
        })
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          const meta = readResourceErrorMeta(e, '')
          setAsyncState({
            key: localPath,
            url: null,
            loading: false,
            failed: true,
            reason: meta.message,
            errorCode: meta.code,
            suggestedRoot: meta.suggestedRoot
          })
        }
      })
    return () => {
      controller.abort()
      if (objectUrl && objectUrl.startsWith('blob:')) {
        URL.revokeObjectURL(objectUrl)
        objectUrl = null
      }
    }
  }, [imageLoadingEnabled, localPath, syncUrl, loadLocalImageUrl, attempt])

  if (!imageLoadingEnabled || localPath === null || syncUrl !== null) {
    return { url: syncUrl, localPath, pathLabel, loading: false, failed: false }
  }
  if (!loadLocalImageUrl) {
    return { url: null, localPath, pathLabel, loading: false, failed: true }
  }
  if (asyncState.key !== localPath) {
    return { url: null, localPath, pathLabel, loading: true, failed: false }
  }
  return {
    url: asyncState.url,
    localPath,
    pathLabel,
    loading: asyncState.loading,
    reason: asyncState.reason,
    errorCode: asyncState.errorCode,
    suggestedRoot: asyncState.suggestedRoot,
    failed: asyncState.failed
  }
}

function resolveImageUrl(
  rawSrc: string,
  resolveLocalImageUrl?: (localPath: string) => string | null
): { readonly url: string | null; readonly localPath: string | null; readonly pathLabel: string } {
  if (!isAutoRenderableImageSrc(rawSrc)) {
    return { url: null, localPath: null, pathLabel: rawSrc }
  }
  const localPath = extractLocalFilePath(rawSrc)
  if (localPath !== null) {
    return {
      url: resolveLocalImageUrl ? resolveLocalImageUrl(localPath) : null,
      localPath,
      pathLabel: localPath
    }
  }
  return { url: rawSrc, localPath: null, pathLabel: rawSrc }
}

function ExternalImageLinkCard({ alt, src }: { readonly alt: string; readonly src: string }) {
  const t = useT()
  const host = extractExternalImageDomain(src)
  const label = alt && alt !== src ? alt : host
  return (
    <span className="hb-md__ext-img-card" data-external-image-blocked="true">
      <span className="hb-md__ext-img-meta">
        <span className="hb-md__ext-img-title" title={src}>
          {label}
        </span>
        <span className="hb-md__ext-img-hint">{t('chat.externalImageBlocked', { host })}</span>
      </span>
      <a
        className="hb-md__ext-img-link"
        href={src}
        target="_blank"
        rel="noopener noreferrer"
        title={src}
      >
        {t('chat.externalImageOpen')}
      </a>
    </span>
  )
}

function CodeBlock({ language, content }: { readonly language: string; readonly content: string }) {
  const t = useT()
  return (
    <div className="hb-md__codeblock" data-code-lang={language || ''}>
      <div className="hb-md__codeblock-header">
        <span className="hb-md__codeblock-lang">{language || 'text'}</span>
        <CopyButton
          text={content}
          size="sm"
          variant="ghost"
          ariaLabel={t('chat.copyCodeAria')}
          className="hb-md__copy-btn"
        />
      </div>
      <pre className="hb-md__pre">
        <code>{content}</code>
      </pre>
    </div>
  )
}

function ImagePreviewCard({
  image,
  resolveLocalImageUrl
}: {
  readonly image: PreviewableImageRef
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
}) {
  const t = useT()
  const { locale } = useI18n()
  const zh = locale === 'zh'
  const [attempt, setAttempt] = useState(0)
  const [imgError, setImgError] = useState(false)
  const [authorizing, setAuthorizing] = useState(false)
  const [authError, setAuthError] = useState('')
  const reader = useContext(ResourceContext)
  const parentFile = useContext(ParentFile)
  const loadLocalImageUrl = useContext(LocalImageLoader)
  const preview = usePreviewController()
  const enabled = useContext(ImageLoading)
  const readerRef = useRef(reader)
  readerRef.current = reader

  const { url, localPath, pathLabel, loading, failed, reason, errorCode, suggestedRoot } =
    useResolvedImageSource(image.src, resolveLocalImageUrl, attempt)

  useEffect(() => {
    setImgError(false)
    setAuthError('')
  }, [url])

  if (!enabled) return null
  const displayName = image.alt || pathLabel.split('/').pop() || 'image'

  if (loading) {
    return (
      <div className="hb-md__img-fallback" role="status">
        {t('chat.imagePreviewLoading')}
      </div>
    )
  }

  if (!url || failed || imgError) {
    const targetDir = suggestedRoot || (localPath?.startsWith('/') ? parentDirOf(localPath) : '')
    const canAuthorize =
      !reader?.forward && !!reader?.authorizeRoot && errorCode === 'UNAUTHORIZED_ROOT' && !!targetDir
    return (
      <div className="hb-md__img-fallback" role="status">
        <div>{reason || t('chat.imagePreviewError', { path: pathLabel })}</div>
        {authError && <small role="alert">{authError}</small>}
        {localPath && reader && (
          <div className="hb-md__error-actions">
            {canAuthorize && (
              <Button
                size="sm"
                variant="primary"
                disabled={authorizing}
                title={targetDir}
                onClick={() => {
                  if (!reader.authorizeRoot || !targetDir) return
                  setAuthorizing(true)
                  setAuthError('')
                  void reader
                    .authorizeRoot(targetDir)
                    .then(() => {
                      setImgError(false)
                      setAttempt((n) => n + 1)
                    })
                    .catch((e) =>
                      setAuthError(
                        readResourceErrorMeta(
                          e,
                          zh ? '授权目录失败' : 'Failed to authorize folder'
                        ).message
                      )
                    )
                    .finally(() => setAuthorizing(false))
                }}
              >
                {zh ? '授权此目录并重试' : 'Authorize folder & retry'}
              </Button>
            )}
            <Button
              size="sm"
              disabled={authorizing}
              onClick={() => {
                setImgError(false)
                setAttempt((n) => n + 1)
              }}
            >
              {t('workbench.retry')}
            </Button>
            <FileActions path={localPath} parentFile={parentFile} reader={reader} />
          </div>
        )}
      </div>
    )
  }

  const openInLightbox = () => {
    if (!preview) return
    const target: PreviewTarget = {
      source: 'resource',
      path: localPath ?? image.src,
      displayName,
      parentFile,
      reader: readerRef.current,
      getReader: () => readerRef.current,
      ...(localPath === null ? { directUrl: url } : {}),
      resolveLocalImageUrl,
      loadLocalImageUrl
    }
    preview.openPreview(target)
  }

  return (
    <figure className="hb-md__img-card">
      <button
        type="button"
        className="hb-md__img-trigger"
        aria-label={t('chat.imageZoomAria', { name: displayName })}
        onClick={openInLightbox}
      >
        <img
          src={url}
          alt={displayName}
          loading="lazy"
          className="hb-md__img"
          onError={() => setImgError(true)}
        />
      </button>
      <figcaption className="hb-md__img-caption">
        <span className="hb-md__img-name" title={pathLabel}>
          {displayName}
        </span>
        <span className="hb-md__img-path" title={pathLabel}>
          {pathLabel}
        </span>
        {isOpenableImageLink(url, pathLabel) ? (
          <a className="hb-md__img-open" href={url} target="_blank" rel="noopener noreferrer">
            {t('chat.imageOpenOriginal')}
          </a>
        ) : null}
      </figcaption>
    </figure>
  )
}

function ImagePreviewGallery({
  images,
  resolveLocalImageUrl
}: {
  readonly images: readonly PreviewableImageRef[]
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
}) {
  const imageLoadingEnabled = useContext(ImageLoading)
  if (!imageLoadingEnabled || images.length === 0) return null
  return (
    <div className="hb-md__img-gallery">
      {images.map((img) => (
        <ImagePreviewCard
          key={img.src}
          image={img}
          resolveLocalImageUrl={resolveLocalImageUrl}
        />
      ))}
    </div>
  )
}

function InlineImageLink({
  src,
  alt,
  children
}: {
  readonly src: string
  readonly alt: string
  readonly children: ReactNode
}) {
  const reader = useContext(ResourceContext)
  const parentFile = useContext(ParentFile)
  const resolveLocalImageUrl = useContext(LocalImageResolver)
  const loadLocalImageUrl = useContext(LocalImageLoader)
  const preview = usePreviewController()
  const readerRef = useRef(reader)
  readerRef.current = reader

  const { url, localPath, pathLabel } = resolveImageUrl(src, resolveLocalImageUrl)
  const canOpen = Boolean(preview && (url || (localPath !== null && (reader || loadLocalImageUrl))))
  if (!canOpen) {
    return (
      <code className="hb-md__inline-code" title={pathLabel}>
        {children}
      </code>
    )
  }

  return (
    <button
      type="button"
      className="hb-md__file-link"
      title={pathLabel}
      onContextMenu={
        localPath !== null && reader
          ? (event) => {
              event.preventDefault()
              preview!.openPreview({
                source: 'resource',
                path: localPath,
                displayName: alt,
                parentFile,
                reader: readerRef.current,
                getReader: () => readerRef.current,
                resolveLocalImageUrl,
                loadLocalImageUrl,
                actionsOnly: true
              })
            }
          : undefined
      }
      onClick={() => {
        preview!.openPreview({
          source: 'resource',
          path: localPath ?? src,
          displayName: alt,
          parentFile,
          reader: readerRef.current,
          getReader: () => readerRef.current,
          ...(localPath === null && url ? { directUrl: url } : {}),
          resolveLocalImageUrl,
          loadLocalImageUrl
        })
      }}
    >
      {children}
    </button>
  )
}

function renderInlines(
  nodes: readonly MarkdownInline[],
  keyPrefix: string,
  resolveLocalImageUrl: ((localPath: string) => string | null) | undefined
): ReactNode {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    switch (node.type) {
      case 'text':
        return <Fragment key={key}>{node.value}</Fragment>
      case 'code': {
        const codeResource = matchInlineCodeResource(node.value)
        if (codeResource) {
          const resolvedPath = isLoopback(codeResource.path)
            ? codeResource.path
            : (extractLocalFilePath(codeResource.path) ?? codeResource.path)
          return (
            <ResourceLink key={key} path={resolvedPath} lineRange={codeResource.lineRange}>
              {node.value}
            </ResourceLink>
          )
        }
        return (
          <code key={key} className="hb-md__inline-code">
            {node.value}
          </code>
        )
      }
      case 'strong':
        return <strong key={key}>{renderInlines(node.children, key, resolveLocalImageUrl)}</strong>
      case 'em':
        return <em key={key}>{renderInlines(node.children, key, resolveLocalImageUrl)}</em>
      case 'strike':
        return <del key={key}>{renderInlines(node.children, key, resolveLocalImageUrl)}</del>
      case 'image': {
        if (isExternalHttpUrl(node.src) || !isAutoRenderableImageSrc(node.src)) {
          return <ExternalImageLinkCard key={key} alt={node.alt} src={node.src} />
        }
        return (
          <InlineImageLink key={key} src={node.src} alt={node.alt}>
            {node.alt}
          </InlineImageLink>
        )
      }
      case 'link': {
        if (isLoopback(node.href)) {
          return (
            <ResourceLink key={key} path={node.href}>
              {renderInlines(node.label, key, resolveLocalImageUrl)}
            </ResourceLink>
          )
        }
        const parsedRef = parseResourceRef(node.href)
        const localPath = extractLocalFilePath(parsedRef.path)
        if (localPath !== null) {
          return (
            <ResourceLink key={key} path={localPath} lineRange={parsedRef.lineRange}>
              {renderInlines(node.label, key, resolveLocalImageUrl)}
            </ResourceLink>
          )
        }

        return (
          <a key={key} className="hb-md__link" href={node.href} target="_blank" rel="noopener noreferrer">
            {renderInlines(node.label, key, resolveLocalImageUrl)}
          </a>
        )
      }
    }
  })
}

function renderBlocks(
  blocks: readonly MarkdownBlock[],
  keyPrefix: string,
  resolveLocalImageUrl: ((localPath: string) => string | null) | undefined,
  loadImages: boolean,
  streaming?: boolean
): ReactNode {
  const lastIndex = blocks.length - 1
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`
    const showCursorHere = Boolean(streaming && index === lastIndex)

    switch (block.type) {
      case 'heading': {
        const children = (
          <>
            {renderInlines(block.inlines, key, resolveLocalImageUrl)}
            {showCursorHere ? <span className="hb-md__cursor" aria-hidden="true" /> : null}
          </>
        )
        if (block.level === 1)
          return (
            <h1 key={key} className="hb-md__h1">
              {children}
            </h1>
          )
        if (block.level === 2)
          return (
            <h2 key={key} className="hb-md__h2">
              {children}
            </h2>
          )
        if (block.level === 3)
          return (
            <h3 key={key} className="hb-md__h3">
              {children}
            </h3>
          )
        return (
          <h4 key={key} className="hb-md__h4">
            {children}
          </h4>
        )
      }

      case 'paragraph': {
        const previewImages = loadImages ? collectPreviewableImages(block.inlines) : []
        const onlyImageNodes =
          loadImages &&
          block.inlines.length > 0 &&
          block.inlines.every(
            (n) =>
              (n.type === 'image' && isAutoRenderableImageSrc(n.src)) ||
              (n.type === 'text' && n.value.trim() === '')
          )
        return (
          <Fragment key={key}>
            {!onlyImageNodes ? (
              <p className="hb-md__p">
                {renderInlines(block.inlines, key, resolveLocalImageUrl)}
                {showCursorHere ? <span className="hb-md__cursor" aria-hidden="true" /> : null}
              </p>
            ) : null}
            {loadImages ? (
              <ImagePreviewGallery
                images={previewImages}
                resolveLocalImageUrl={resolveLocalImageUrl}
              />
            ) : null}
          </Fragment>
        )
      }

      case 'code':
        return (
          <Fragment key={key}>
            <CodeBlock language={block.language} content={block.content} />
            {showCursorHere ? <span className="hb-md__cursor" aria-hidden="true" /> : null}
          </Fragment>
        )

      case 'list': {
        const listItems = block.items.map((item, itemIdx) => {
          const isLastItem = showCursorHere && itemIdx === block.items.length - 1
          const itemImages = loadImages ? collectPreviewableImages(item) : []
          return (
            <li key={`${key}-li-${itemIdx}`}>
              <span>
                {renderInlines(item, `${key}-li-${itemIdx}`, resolveLocalImageUrl)}
                {isLastItem ? <span className="hb-md__cursor" aria-hidden="true" /> : null}
              </span>
              {loadImages ? (
                <ImagePreviewGallery
                  images={itemImages}
                  resolveLocalImageUrl={resolveLocalImageUrl}
                />
              ) : null}
            </li>
          )
        })
        if (block.ordered) {
          return (
            <ol key={key} className="hb-md__ol" start={block.start !== 1 ? block.start : undefined}>
              {listItems}
            </ol>
          )
        }
        return (
          <ul key={key} className="hb-md__ul">
            {listItems}
          </ul>
        )
      }

      case 'blockquote':
        return (
          <blockquote key={key} className="hb-md__quote">
            {renderBlocks(block.blocks, `${key}-q`, resolveLocalImageUrl, loadImages, showCursorHere)}
          </blockquote>
        )

      case 'table':
        return (
          <Fragment key={key}>
            <div className="hb-md__table-wrap">
              <table className="hb-md__table">
                <thead>
                  <tr>
                    {block.headers.map((header, colIdx) => (
                      <th
                        key={`${key}-th-${colIdx}`}
                        style={
                          block.alignments[colIdx] ? { textAlign: block.alignments[colIdx]! } : undefined
                        }
                      >
                        {renderInlines(header, `${key}-th-${colIdx}`, resolveLocalImageUrl)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIdx) => (
                    <tr key={`${key}-tr-${rowIdx}`}>
                      {row.map((cell, colIdx) => (
                        <td
                          key={`${key}-td-${rowIdx}-${colIdx}`}
                          style={
                            block.alignments[colIdx] ? { textAlign: block.alignments[colIdx]! } : undefined
                          }
                        >
                          {renderInlines(cell, `${key}-td-${rowIdx}-${colIdx}`, resolveLocalImageUrl)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {showCursorHere ? <span className="hb-md__cursor" aria-hidden="true" /> : null}
          </Fragment>
        )

      case 'hr':
        return (
          <Fragment key={key}>
            <hr className="hb-md__hr" />
            {showCursorHere ? <span className="hb-md__cursor" aria-hidden="true" /> : null}
          </Fragment>
        )
    }
  })
}

export function UnifiedPreviewProvider({
  active = true,
  children
}: {
  readonly active?: boolean
  readonly children: ReactNode
}) {
  const existing = usePreviewController()
  if (existing) return <>{children}</>
  return (
    <PreviewLightboxHost
      active={active}
      renderMarkdown={({ content, parentFile, reader, resolveLocalImageUrl, loadLocalImageUrl }) => (
        <MarkdownContent
          content={content}
          parentFile={parentFile}
          resources={reader}
          loadImages={false}
          resolveLocalImageUrl={resolveLocalImageUrl}
          loadLocalImageUrl={loadLocalImageUrl}
        />
      )}
    >
      {children}
    </PreviewLightboxHost>
  )
}

function ReaderChangeNotifier({ reader }: { readonly reader?: ResourceReader }) {
  const preview = usePreviewController()
  useLayoutEffect(() => {
    preview?.notifyReaderUpdated()
  }, [reader, preview])
  return null
}

export function MarkdownContent({
  loadImages = true,
  content,
  streaming,
  resources,
  parentFile,
  resolveLocalImageUrl: resolveLegacy,
  loadLocalImageUrl: loadLegacy
}: MarkdownContentProps) {
  const inherited = useContext(ResourceContext)
  const reader = resources ?? inherited
  const resolveLocalImageUrl = reader ? undefined : resolveLegacy
  const loadLocalImageUrl = useMemo<LoadLocalImageFn | undefined>(() => {
    if (!reader) return loadLegacy
    return async (path, signal) => {
      try {
        const { blob } = await reader.load(path, signal, parentFile)
        if (!blob.type.startsWith('image/')) return null
        return URL.createObjectURL(blob)
      } catch (error) {
        if (!reader.forward && path.startsWith('/') && loadLegacy && !signal.aborted) {
          const fallbackUrl = await loadLegacy(path, signal)
          if (fallbackUrl) return fallbackUrl
        }
        throw error
      }
    }
  }, [reader, parentFile, loadLegacy])
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content])

  if (blocks.length === 0) {
    return streaming ? (
      <div className="hb-md">
        <span className="hb-md__cursor" aria-hidden="true" />
      </div>
    ) : null
  }

  return (
    <UnifiedPreviewProvider>
      <ReaderChangeNotifier reader={reader} />
      <ResourceContext.Provider value={reader}>
        <ParentFile.Provider value={parentFile}>
          <LocalImageResolver.Provider value={resolveLocalImageUrl}>
            <LocalImageLoader.Provider value={loadLocalImageUrl}>
              <div className="hb-md">
                <ImageLoading.Provider value={loadImages}>
                  {renderBlocks(blocks, 'md', resolveLocalImageUrl, loadImages, streaming)}
                </ImageLoading.Provider>
              </div>
            </LocalImageLoader.Provider>
          </LocalImageResolver.Provider>
        </ParentFile.Provider>
      </ResourceContext.Provider>
    </UnifiedPreviewProvider>
  )
}

export function isLoopback(path: string) {
  return isLoopbackUrl(path)
}

export function MessageText({
  text,
  resources
}: {
  readonly text: string
  readonly resources?: ResourceReader
}) {
  const inherited = useContext(ResourceContext)
  const reader = resources ?? inherited
  const segments = useMemo(() => tokenizePromptResources(text), [text])

  if (!reader) {
    const parts: ReactNode[] = []
    let start = 0
    for (let i = 0; i < text.length; i++) {
      const url = tokenizeExternalAt(text, i)
      if (!url) continue
      parts.push(
        text.slice(start, i),
        <a
          key={i}
          className="hb-md__link"
          target="_blank"
          rel="noopener noreferrer"
          href={url}
        >
          {url}
        </a>
      )
      start = i + url.length
      i = start - 1
    }
    return (
      <>
        {parts}
        {text.slice(start)}
      </>
    )
  }

  return (
    <UnifiedPreviewProvider>
      <ReaderChangeNotifier reader={reader} />
      <ResourceContext.Provider value={reader}>
        {segments.map((seg, idx) => {
          if (seg.type === 'text') return <Fragment key={idx}>{seg.value}</Fragment>
          if (seg.type === 'external-link') {
            return (
              <a
                key={idx}
                className="hb-md__link"
                target="_blank"
                rel="noopener noreferrer"
                href={seg.href}
              >
                {seg.label}
              </a>
            )
          }
          const resolvedPath = isLoopback(seg.path)
            ? seg.path
            : (extractLocalFilePath(seg.path) ?? seg.path)
          return (
            <ResourceLink key={idx} path={resolvedPath} lineRange={seg.lineRange}>
              {seg.label}
            </ResourceLink>
          )
        })}
      </ResourceContext.Provider>
    </UnifiedPreviewProvider>
  )
}

function tokenizeExternalAt(text: string, index: number): string | null {
  if (index && !/[\s<（(：]/.test(text[index - 1]!)) return null
  if (!/^https?:\/\//i.test(text.slice(index, index + 8))) return null
  const m = /^https?:\/\/[^\s<>"'\x60，。；！？）]+/i.exec(text.slice(index, index + 4096))
  if (!m) return null
  let url = m[0].replace(/[.,;!]+$/, '')
  let balance = 0
  for (const c of url) balance += c === '(' ? 1 : c === ')' ? -1 : 0
  while (balance++ < 0 && url.endsWith(')')) url = url.slice(0, -1)
  return !isLoopback(url) ? url : null
}

export function ResourceLink({
  path,
  lineRange,
  children
}: {
  readonly path: string
  readonly lineRange?: ResourceLineRange
  readonly children: ReactNode
}) {
  const resources = useContext(ResourceContext)
  const parent = useContext(ParentFile)
  const resolveLocalImageUrl = useContext(LocalImageResolver)
  const loadLocalImageUrl = useContext(LocalImageLoader)
  const preview = usePreviewController()
  const readerRef = useRef(resources)
  readerRef.current = resources

  const parsed = parseResourceRef(path)
  const cleanPath = isLoopback(path) ? path : parsed.path
  const effectiveRange = lineRange ?? parsed.lineRange
  const web = isLoopback(cleanPath)

  if (web && !resources?.forward) {
    return (
      <a href={cleanPath} target="_blank" rel="noopener noreferrer" className="hb-md__link">
        {children}
      </a>
    )
  }
  if (!resources || !preview) {
    return (
      <code className="hb-md__inline-code" title={cleanPath}>
        {children}
      </code>
    )
  }

  const titleHint = effectiveRange
    ? `${cleanPath}:${effectiveRange.startLine}${effectiveRange.endLine ? `-${effectiveRange.endLine}` : ''}`
    : cleanPath

  return (
    <button
      type="button"
      className="hb-md__file-link"
      title={titleHint}
      onContextMenu={
        web
          ? undefined
          : (event) => {
              event.preventDefault()
              preview.openPreview({
                source: 'resource',
                path: cleanPath,
                lineRange: effectiveRange,
                parentFile: parent,
                reader: readerRef.current,
                getReader: () => readerRef.current,
                resolveLocalImageUrl,
                loadLocalImageUrl,
                actionsOnly: true
              })
            }
      }
      onClick={() => {
        preview.openPreview({
          source: 'resource',
          path: cleanPath,
          lineRange: effectiveRange,
          parentFile: parent,
          reader: readerRef.current,
          getReader: () => readerRef.current,
          resolveLocalImageUrl,
          loadLocalImageUrl,
          actionsOnly: false
        })
      }}
    >
      {children}
    </button>
  )
}
