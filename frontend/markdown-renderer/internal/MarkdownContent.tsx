import { bareResource, canOpenResource, isVideoResource, type ResourceMediaKind } from '@harbor/contracts'
import './markdown.css'
import { createContext, Fragment, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Button, CopyButton, Modal, useI18n, useOverlayHistory, useT } from '../../design-system/index.js'
import {
  collectPreviewableImages,
  extractExternalImageDomain,
  extractLocalFilePath,
  isAutoRenderableImageSrc,
  isExternalHttpUrl,
  isImageHref,
  parseMarkdownBlocks,
  type MarkdownBlock,
  type MarkdownInline,
  type PreviewableImageRef
} from './markdown-parser.js'

export type LoadLocalImageFn = (localPath: string, signal: AbortSignal) => Promise<string | null>

const ImageLoading = createContext(true)
const LocalImageLoader = createContext<LoadLocalImageFn | undefined>(undefined)

export interface MarkdownContentProps {
  readonly resources?: Reader
  readonly parentFile?: string
  readonly loadImages?: boolean
  readonly content: string
  readonly streaming?: boolean
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly loadLocalImageUrl?: LoadLocalImageFn
}

interface LightboxImage {
  readonly url?: string
  readonly localPath?: string
  readonly alt: string
  readonly pathLabel: string
}

function parentDirOf(filePath: string): string {
  const clean = filePath.replace(/\/+$/, '')
  const idx = clean.lastIndexOf('/')
  return idx > 0 ? clean.slice(0, idx) : ''
}

function readErrorMeta(error: unknown, fallback: string): {
  readonly message: string
  readonly code?: string
  readonly suggestedRoot?: string
} {
  if (error instanceof Error) {
    const meta = error as Error & { code?: unknown; suggestedRoot?: unknown }
    return {
      message: error.message || fallback,
      code: typeof meta.code === 'string' ? meta.code : undefined,
      suggestedRoot: typeof meta.suggestedRoot === 'string' ? meta.suggestedRoot : undefined
    }
  }
  return { message: fallback }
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
  const autoRenderable = isAutoRenderableImageSrc(rawSrc)
  const localPath = autoRenderable ? extractLocalFilePath(rawSrc) : null
  const imageLoadingEnabled = useContext(ImageLoading) || (!!localPath && !!loadLocalImageUrl)
  const syncUrl = !autoRenderable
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
          const meta = readErrorMeta(e, '')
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

function isOpenableImageLink(url: string | null, pathLabel: string): url is string {
  if (!url) return false
  // Same-origin blob: URLs do not inherit /api/local-image HTTP CSP headers; never open SVG blobs as top-level documents.
  if (url.startsWith('blob:') && pathLabel.trim().toLowerCase().endsWith('.svg')) {
    return false
  }
  return true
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
  resolveLocalImageUrl,
  onZoom
}: {
  readonly image: PreviewableImageRef
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly onZoom: (item: LightboxImage) => void
}) {
  const t = useT()
  const { locale } = useI18n()
  const zh = locale === 'zh'
  const [attempt, setAttempt] = useState(0)
  const [imgError, setImgError] = useState(false)
  const [authorizing, setAuthorizing] = useState(false)
  const [authError, setAuthError] = useState('')
  const reader = useContext(ResourceContext)
  const enabled = useContext(ImageLoading) || (!!reader && !!extractLocalFilePath(image.src))
  const { url, localPath, pathLabel, loading, failed, reason, errorCode, suggestedRoot } = useResolvedImageSource(
    image.src,
    resolveLocalImageUrl,
    attempt
  )
  useEffect(() => {
    setImgError(false)
    setAuthError('')
  }, [url])

  if (!enabled) return <span>{image.alt || pathLabel}</span>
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
    const canAuthorize = !reader?.forward && !!reader?.authorizeRoot && errorCode === 'UNAUTHORIZED_ROOT' && !!targetDir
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
                    .catch((e) => setAuthError(readErrorMeta(e, zh ? '授权目录失败' : 'Failed to authorize folder').message))
                    .finally(() => setAuthorizing(false))
                }}
              >
                {zh ? '授权此目录并重试' : 'Authorize folder & retry'}
              </Button>
            )}
            <Button size="sm" disabled={authorizing} onClick={() => { setImgError(false); setAttempt(n => n + 1) }}>{t('workbench.retry')}</Button>
            <FileActions path={localPath} />
          </div>
        )}
      </div>
    )
  }

  return (
    <figure className="hb-md__img-card">
      <button
        type="button"
        className="hb-md__img-trigger"
        aria-label={t('chat.imageZoomAria', { name: displayName })}
        onClick={() =>
          onZoom(
            localPath !== null
              ? { localPath, alt: displayName, pathLabel }
              : { url, alt: displayName, pathLabel }
          )
        }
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
  resolveLocalImageUrl,
  onZoom
}: {
  readonly images: readonly PreviewableImageRef[]
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly onZoom: (item: LightboxImage) => void
}) {
  if (images.length === 0) return null
  return (
    <div className="hb-md__img-gallery">
      {images.map((img) => (
        <ImagePreviewCard
          key={img.src}
          image={img}
          resolveLocalImageUrl={resolveLocalImageUrl}
          onZoom={onZoom}
        />
      ))}
    </div>
  )
}

function renderInlines(
  nodes: readonly MarkdownInline[],
  keyPrefix: string,
  resolveLocalImageUrl: ((localPath: string) => string | null) | undefined,
  onZoom: (item: LightboxImage) => void
): ReactNode {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    switch (node.type) {
      case 'text':
        return <Fragment key={key}>{node.value}</Fragment>
      case 'code':
        if (
          (bareResource(node.value, 0) === node.value && !/^https?:/i.test(node.value)) ||
          isLoopback(node.value) ||
          /^(?:file:\/\/\/|\.{1,2}\/|\/(?:Users|Volumes|home|tmp|private|var|mnt|opt)\/)[^\n]+\.\w{1,10}$/.test(node.value)
        )
          return (
            <ResourceLink key={key} path={extractLocalFilePath(node.value) ?? node.value}>
              {node.value}
            </ResourceLink>
          )
        return (
          <code key={key} className="hb-md__inline-code">
            {node.value}
          </code>
        )
      case 'strong':
        return <strong key={key}>{renderInlines(node.children, key, resolveLocalImageUrl, onZoom)}</strong>
      case 'em':
        return <em key={key}>{renderInlines(node.children, key, resolveLocalImageUrl, onZoom)}</em>
      case 'strike':
        return <del key={key}>{renderInlines(node.children, key, resolveLocalImageUrl, onZoom)}</del>
      case 'image': {
        if (isExternalHttpUrl(node.src) || !isAutoRenderableImageSrc(node.src)) {
          return <ExternalImageLinkCard key={key} alt={node.alt} src={node.src} />
        }
        // Rendered in the block's preview gallery right below; show a quiet inline chip if mixed with text
        const { url, localPath, pathLabel } = resolveImageUrl(node.src, resolveLocalImageUrl)
        if (!url && localPath === null) {
          return (
            <code key={key} className="hb-md__inline-code" title={pathLabel}>
              {node.alt}
            </code>
          )
        }
        return (
          <button
            key={key}
            type="button"
            className="hb-md__file-link"
            title={pathLabel}
            onClick={() =>
              onZoom(
                localPath !== null
                  ? { localPath, alt: node.alt, pathLabel }
                  : { url: url!, alt: node.alt, pathLabel }
              )
            }
          >
            {node.alt}
          </button>
        )
      }
      case 'link': {
        const localPath = extractLocalFilePath(node.href)
        if (isLoopback(node.href))
          return (
            <ResourceLink key={key} path={node.href}>
              {renderInlines(node.label, key, resolveLocalImageUrl, onZoom)}
            </ResourceLink>
          )
        if (localPath !== null) {
          if (isImageHref(node.href)) {
            const { url } = resolveImageUrl(node.href, resolveLocalImageUrl)
            return (
              <button
                key={key}
                type="button"
                className="hb-md__file-link"
                title={localPath}
                onClick={() =>
                  onZoom(
                    url
                      ? { url, localPath, alt: localPath.split('/').pop() || 'image', pathLabel: localPath }
                      : { localPath, alt: localPath.split('/').pop() || 'image', pathLabel: localPath }
                  )
                }
              >
                {renderInlines(node.label, key, resolveLocalImageUrl, onZoom)}
              </button>
            )
          }
          return (
            <ResourceLink key={key} path={localPath}>
              {renderInlines(node.label, key, resolveLocalImageUrl, onZoom)}
            </ResourceLink>
          )
        }

        return (
          <a key={key} className="hb-md__link" href={node.href} target="_blank" rel="noopener noreferrer">
            {renderInlines(node.label, key, resolveLocalImageUrl, onZoom)}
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
  onZoom: (item: LightboxImage) => void,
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
            {renderInlines(block.inlines, key, resolveLocalImageUrl, onZoom)}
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
        const previewImages = collectPreviewableImages(block.inlines)
        const onlyImageNodes =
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
                {renderInlines(block.inlines, key, resolveLocalImageUrl, onZoom)}
                {showCursorHere ? <span className="hb-md__cursor" aria-hidden="true" /> : null}
              </p>
            ) : null}
            <ImagePreviewGallery
              images={previewImages}
              resolveLocalImageUrl={resolveLocalImageUrl}
              onZoom={onZoom}
            />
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
          const itemImages = collectPreviewableImages(item)
          return (
            <li key={`${key}-li-${itemIdx}`}>
              <span>
                {renderInlines(item, `${key}-li-${itemIdx}`, resolveLocalImageUrl, onZoom)}
                {isLastItem ? <span className="hb-md__cursor" aria-hidden="true" /> : null}
              </span>
              <ImagePreviewGallery
                images={itemImages}
                resolveLocalImageUrl={resolveLocalImageUrl}
                onZoom={onZoom}
              />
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
            {renderBlocks(block.blocks, `${key}-q`, resolveLocalImageUrl, onZoom, showCursorHere)}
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
                        {renderInlines(header, `${key}-th-${colIdx}`, resolveLocalImageUrl, onZoom)}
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
                          {renderInlines(cell, `${key}-td-${rowIdx}-${colIdx}`, resolveLocalImageUrl, onZoom)}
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

function ImageLightboxModal({
  lightboxImage,
  resolveLocalImageUrl,
  onClose
}: {
  readonly lightboxImage: LightboxImage | null
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly onClose: () => void
}) {
  const t = useT()
  const { locale } = useI18n()
  const zh = locale === 'zh'
  const reader = useContext(ResourceContext)
  const [attempt, setAttempt] = useState(0)
  const [authorizing, setAuthorizing] = useState(false)
  const [authError, setAuthError] = useState('')
  useOverlayHistory(lightboxImage !== null, () => {
    onClose()
    return true
  })
  const rawSrc = lightboxImage?.localPath ?? lightboxImage?.url ?? ''
  useEffect(() => {
    setAuthError('')
  }, [rawSrc])
  const { url, loading, failed, reason, errorCode, suggestedRoot } = useResolvedImageSource(
    rawSrc,
    resolveLocalImageUrl,
    attempt
  )
  const resolvedUrl = lightboxImage ? (lightboxImage.url ?? url) : null
  const targetDir =
    suggestedRoot || (lightboxImage?.localPath?.startsWith('/') ? parentDirOf(lightboxImage.localPath) : '')
  const canAuthorize =
    !reader?.forward && !!reader?.authorizeRoot && errorCode === 'UNAUTHORIZED_ROOT' && !!targetDir

  return (
    <Modal
      open={lightboxImage !== null}
      onClose={onClose}
      title={lightboxImage?.alt ?? t('chat.imageLightboxTitle')}
      subtitle={lightboxImage?.pathLabel}
      size="lg"
      footer={
        lightboxImage ? (
          <>
            {resolvedUrl && lightboxImage.localPath && <a className="hb-btn hb-btn--md" href={resolvedUrl} download={lightboxImage.localPath.split('/').pop()}>{t('chat.downloadFile')}</a>}
            <Button variant="ghost" onClick={onClose}>
              {t('common.close')}
            </Button>
            {isOpenableImageLink(resolvedUrl, lightboxImage.pathLabel) ? (
              <a
                className="hb-btn hb-btn--md hb-btn--primary"
                href={resolvedUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t('chat.imageOpenOriginal')}
              </a>
            ) : null}
          </>
        ) : undefined
      }
    >
      {lightboxImage?.localPath && <FileActions path={lightboxImage.localPath} />}
      {lightboxImage ? (
        loading && !resolvedUrl ? (
          <div className="hb-md__img-fallback" role="status">
            {t('chat.imagePreviewLoading')}
          </div>
        ) : !resolvedUrl || failed ? (
          <div className="hb-md__img-fallback" role="status">
            <div>{reason || t('chat.imagePreviewError', { path: lightboxImage.pathLabel })}</div>
            {authError && <small role="alert">{authError}</small>}
            <div className="hb-md__error-actions">
              {canAuthorize && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={authorizing}
                  title={targetDir}
                  onClick={() => {
                    if (!reader?.authorizeRoot || !targetDir) return
                    setAuthorizing(true)
                    setAuthError('')
                    void reader
                      .authorizeRoot(targetDir)
                      .then(() => setAttempt((n) => n + 1))
                      .catch((e) =>
                        setAuthError(readErrorMeta(e, zh ? '授权目录失败' : 'Failed to authorize folder').message)
                      )
                      .finally(() => setAuthorizing(false))
                  }}
                >
                  {zh ? '授权此目录并重试' : 'Authorize folder & retry'}
                </Button>
              )}
              <Button size="sm" disabled={authorizing} onClick={() => setAttempt((n) => n + 1)}>
                {t('workbench.retry')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="hb-md__lightbox-stage">
            <img src={resolvedUrl} alt={lightboxImage.alt} className="hb-md__lightbox-img" />
          </div>
        )
      ) : null}
    </Modal>
  )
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
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null)
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content])

  if (blocks.length === 0) {
    return streaming ? (
      <div className="hb-md">
        <span className="hb-md__cursor" aria-hidden="true" />
      </div>
    ) : null
  }

  return (
    <ResourceContext.Provider value={reader}>
      <ParentFile.Provider value={parentFile}>
        <LocalImageLoader.Provider value={loadLocalImageUrl}>
          <div className="hb-md">
            <ImageLoading.Provider value={loadImages}>
              {renderBlocks(blocks, 'md', resolveLocalImageUrl, setLightboxImage, streaming)}
            </ImageLoading.Provider>
          </div>

          <ImageLightboxModal
            lightboxImage={lightboxImage}
            resolveLocalImageUrl={resolveLocalImageUrl}
            onClose={() => setLightboxImage(null)}
          />
        </LocalImageLoader.Provider>
      </ParentFile.Provider>
    </ResourceContext.Provider>
  )
}

interface Reader {
  localAction?: (path: string, action: 'open' | 'reveal', parent?: string) => Promise<void>
  authorizeRoot?: (dir: string) => Promise<void>
  forward: boolean
  load: (
    path: string,
    signal: AbortSignal,
    parent?: string,
    onProgress?: (loaded: number, total: number) => void
  ) => Promise<{ blob: Blob; name: string; kind?: ResourceMediaKind }>
}
export const ResourceContext = createContext<Reader | undefined>(undefined)
const ParentFile = createContext<string | undefined>(undefined)
export function isLoopback(path: string) {
  try {
    return ['127.0.0.1', '0.0.0.0', 'localhost', '[::1]'].includes(new URL(path).hostname)
  } catch {
    return false
  }
}

const isolation =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'\">"

export function MessageText({ text }: { text: string }) {
  const parts: ReactNode[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const url = bareResource(text, i)
    if (!url || !/^https?:/i.test(url) || isLoopback(url)) continue
    parts.push(text.slice(start, i), <a key={i} className="hb-md__link" target="_blank" rel="noopener noreferrer" href={url}>{url}</a>)
    start = i + url.length
    i = start - 1
  }
  return <>{parts}{text.slice(start)}</>
}

function FileActions({ path }: { path: string }) {
  const reader = useContext(ResourceContext)
  const parent = useContext(ParentFile)
  const { locale } = useI18n()
  const zh = locale === 'zh'
  const [busy, setBusy] = useState(false)
  const [errorMessage, setErrorMessage] = useState('')
  const local = !reader?.forward && reader?.localAction
  async function run(action: 'open' | 'reveal') {
    if (!local || busy) return
    setErrorMessage('')
    setBusy(true)
    try { await local(path, action, parent) }
    catch (e) {
      const fallback = zh
        ? '无法打开原文件，请检查文件是否存在、磁盘挂载和目录授权。'
        : 'Check the original file, mounted volume and folder access.'
      setErrorMessage(readErrorMeta(e, fallback).message)
    }
    finally { setBusy(false) }
  }
  return <div className="hb-md__actions">
    <CopyButton text={path} label={zh ? '复制路径' : 'Copy path'} size="sm" />
    {local && <Button size="sm" disabled={busy} onClick={() => void run('reveal')}>{zh ? '在访达中显示' : 'Show in Finder'}</Button>}
    {local && canOpenResource(path) && <Button size="sm" disabled={busy} onClick={() => void run('open')}>{zh ? '用默认应用打开' : 'Open with default app'}</Button>}
    {errorMessage && <small role="alert">{errorMessage}</small>}
  </div>
}

export function ResourceLink({ path, children }: { path: string; children: ReactNode }) {
  const resources = useContext(ResourceContext)
  const parent = useContext(ParentFile)
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [open, setOpen] = useState(false)
  const [loadError, setLoadError] = useState<{ message: string; code?: string; suggestedRoot?: string } | null>(null)
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null)
  const [authorizing, setAuthorizing] = useState(false)
  const [authError, setAuthError] = useState('')
  const [videoFailed, setVideoFailed] = useState(false)
  const [file, setFile] = useState<{ url: string; name: string; content?: string; size: number; isVideo?: boolean }>()
  const [actionsOnly, setActionsOnly] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const web = isLoopback(path)
  useEffect(() => {
    if (!open || actionsOnly || !resources) return
    const controller = new AbortController()
    const signal = controller.signal
    let url = ''
    setLoadError(null)
    setAuthError('')
    setProgress(null)
    setVideoFailed(false)
    setFile(undefined)
    void resources
      .load(path, signal, parent, (loaded, total) => {
        if (!signal.aborted) setProgress({ loaded, total })
      })
      .then(async ({ blob, name, kind }) => {
        const isVideo = !web && (kind === 'video' || blob.type.startsWith('video/') || isVideoResource(name || path))
        const content =
          web || (!isVideo && blob.type === 'text/plain' && blob.size <= 2 * 1024 * 1024)
            ? await blob.text()
            : undefined
        if (signal.aborted) return
        if (!web) url = URL.createObjectURL(blob)
        setFile({ url, name, content, size: blob.size, isVideo })
      })
      .catch((e) => {
        if (!signal.aborted) setLoadError(readErrorMeta(e, l('无法读取文件', 'File unavailable')))
      })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [open, resources, path, parent, attempt, actionsOnly])
  if (web && !resources?.forward)
    return (
      <a href={path} target="_blank" rel="noopener noreferrer" className="hb-md__link">
        {children}
      </a>
    )
  if (!resources)
    return (
      <code className="hb-md__inline-code" title={path}>
        {children}
      </code>
    )
  const targetDir = loadError?.suggestedRoot || (path.startsWith('/') ? parentDirOf(path) : '')
  const canAuthorize =
    !resources.forward && !!resources.authorizeRoot && loadError?.code === 'UNAUTHORIZED_ROOT' && !!targetDir
  const progressLabel =
    progress && progress.total > 0
      ? ` ${(progress.loaded / 1024 / 1024).toFixed(1)} / ${(progress.total / 1024 / 1024).toFixed(1)} MiB (${Math.min(100, Math.round((progress.loaded / progress.total) * 100))}%)`
      : ''
  return (
    <>
      <button type="button" className="hb-md__file-link" title={path}
        onContextMenu={web ? undefined : event => {
          event.preventDefault()
          setActionsOnly(true)
          setOpen(true)
        }}
        onClick={() => { setActionsOnly(false); setOpen(true) }}>
        {children}
      </button>
      {open && (
        <Modal
          open
          title={actionsOnly ? l('文件操作', 'File actions') : web ? l('原设备网页预览', 'Preview on source host') : (file?.name ?? path.split('/').pop())}
          subtitle={path}
          size="lg"
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setOpen(false)}>
                {l('关闭', 'Close')}
              </Button>
              {!actionsOnly && file?.url && (
                <a className="hb-btn hb-btn--md hb-btn--primary" download={file.name} href={file.url}>
                  {l('下载文件', 'Download')}
                </a>
              )}
            </>
          }
        >
          {!web && <FileActions path={path} />}
          {actionsOnly ? (
            <Button onClick={() => setActionsOnly(false)}>{l('预览和下载', 'Preview and download')}</Button>
          ) : loadError ? (
            <>
              <p role="alert">{loadError.message}</p>
              {authError && <p role="alert">{authError}</p>}
              <div className="hb-md__error-actions">
                {canAuthorize && (
                  <Button
                    variant="primary"
                    disabled={authorizing}
                    title={targetDir}
                    onClick={() => {
                      if (!resources.authorizeRoot || !targetDir) return
                      setAuthorizing(true)
                      setAuthError('')
                      void resources
                        .authorizeRoot(targetDir)
                        .then(() => setAttempt((n) => n + 1))
                        .catch((e) =>
                          setAuthError(readErrorMeta(e, l('授权目录失败', 'Failed to authorize folder')).message)
                        )
                        .finally(() => setAuthorizing(false))
                    }}
                  >
                    {l('授权此目录并重试', 'Authorize folder & retry')}
                  </Button>
                )}
                <Button disabled={authorizing} onClick={() => setAttempt(n => n + 1)}>
                  {l('重试', 'Retry')}
                </Button>
              </div>
            </>
          ) : !file ? (
            <p role="status">{l('正在从原设备读取…', 'Loading from source…')}{progressLabel}</p>
          ) : web ? (
            <>
              <iframe
                title={path}
                className="hb-md__page"
                referrerPolicy="no-referrer"
                sandbox="allow-scripts"
                srcDoc={isolation + file.content}
              />
              <small>
                {l(
                  '隔离预览，登录、外部接口或实时连接可能不可用。',
                  'Isolated preview. Login, external APIs or live connections may be unavailable.'
                )}
              </small>
            </>
          ) : file.isVideo ? (
            videoFailed ? (
              <p role="status">
                {l(
                  '当前浏览器暂无法直接播放该视频，请下载后查看或使用默认应用打开。',
                  'Your browser cannot play this video directly. Download it or open with the default app.'
                )}{' '}
                · {file.name} · {(file.size / 1024 / 1024).toFixed(2)} MiB
              </p>
            ) : (
              <div className="hb-md__video-stage">
                <video
                  className="hb-md__video"
                  src={file.url}
                  controls
                  playsInline
                  preload="metadata"
                  onError={() => setVideoFailed(true)}
                />
              </div>
            )
          ) : file.content === undefined ? (
            <p>
              {l('暂不支持内联预览，可下载后查看', 'Download to view this file')} · {file.name} · {(file.size / 1024 / 1024).toFixed(2)} MiB
            </p>
          ) : /\.(md|markdown)$/i.test(file.name) ? (
            <MarkdownContent content={file.content} parentFile={path} loadImages={false} />
          ) : (
            <pre className="hb-md__source">{file.content}</pre>
          )}
        </Modal>
      )}
    </>
  )
}
