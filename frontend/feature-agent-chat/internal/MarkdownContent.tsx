import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react'
import { Button, CopyButton, Modal, useT } from '../../design-system/index.js'
import {
  collectPreviewableImages,
  extractLocalFilePath,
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

function useResolvedImageSource(
  rawSrc: string,
  resolveLocalImageUrl?: (localPath: string) => string | null
): {
  readonly url: string | null
  readonly localPath: string | null
  readonly pathLabel: string
  readonly loading: boolean
  readonly failed: boolean
} {
  const loadLocalImageUrl = useContext(LocalImageLoader)
  const imageLoadingEnabled = useContext(ImageLoading)
  const localPath = extractLocalFilePath(rawSrc)
  const syncUrl =
    localPath !== null
      ? (resolveLocalImageUrl ? resolveLocalImageUrl(localPath) : null)
      : rawSrc
  const pathLabel = localPath ?? rawSrc

  const [asyncState, setAsyncState] = useState<{
    readonly key: string
    readonly url: string | null
    readonly loading: boolean
    readonly failed: boolean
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
      .catch(() => {
        if (!controller.signal.aborted) {
          setAsyncState({ key: localPath, url: null, loading: false, failed: true })
        }
      })
    return () => {
      controller.abort()
      if (objectUrl && objectUrl.startsWith('blob:')) {
        URL.revokeObjectURL(objectUrl)
        objectUrl = null
      }
    }
  }, [imageLoadingEnabled, localPath, syncUrl, loadLocalImageUrl])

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

function CodeBlock({
  language,
  content
}: {
  readonly language: string
  readonly content: string
}) {
  const t = useT()
  return (
    <div className="hb-chat-md__codeblock">
      <div className="hb-chat-md__codeblock-header">
        <span className="hb-chat-md__codeblock-lang">{language || 'text'}</span>
        <CopyButton
          text={content}
          size="sm"
          variant="ghost"
          ariaLabel={t('chat.copyCodeAria')}
          className="hb-chat-md__copy-btn"
        />
      </div>
      <pre className="hb-chat-md__pre">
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
  const [imgError, setImgError] = useState(false)
  const enabled = useContext(ImageLoading)
  const { url, localPath, pathLabel, loading, failed } = useResolvedImageSource(
    image.src,
    resolveLocalImageUrl
  )
  useEffect(() => {
    setImgError(false)
  }, [url])

  if (!enabled) return <span>{image.alt || pathLabel}</span>
  const displayName = image.alt || pathLabel.split('/').pop() || 'image'

  if (loading) {
    return (
      <div className="hb-chat-md__img-fallback" role="status">
        {t('chat.imagePreviewLoading')}
      </div>
    )
  }

  if (!url || failed || imgError) {
    return (
      <div className="hb-chat-md__img-fallback" role="status">
        {t('chat.imagePreviewError', { path: pathLabel })}
      </div>
    )
  }

  return (
    <figure className="hb-chat-md__img-card">
      <button
        type="button"
        className="hb-chat-md__img-trigger"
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
          className="hb-chat-md__img"
          onError={() => setImgError(true)}
        />
      </button>
      <figcaption className="hb-chat-md__img-caption">
        <span className="hb-chat-md__img-name" title={pathLabel}>
          {displayName}
        </span>
        <span className="hb-chat-md__img-path" title={pathLabel}>
          {pathLabel}
        </span>
        {isOpenableImageLink(url, pathLabel) ? (
          <a
            className="hb-chat-md__img-open"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
          >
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
    <div className="hb-chat-md__img-gallery">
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
        return (
          <code key={key} className="hb-chat-md__inline-code">
            {node.value}
          </code>
        )
      case 'strong':
        return (
          <strong key={key}>
            {renderInlines(node.children, key, resolveLocalImageUrl, onZoom)}
          </strong>
        )
      case 'em':
        return (
          <em key={key}>{renderInlines(node.children, key, resolveLocalImageUrl, onZoom)}</em>
        )
      case 'strike':
        return (
          <del key={key}>{renderInlines(node.children, key, resolveLocalImageUrl, onZoom)}</del>
        )
      case 'image': {
        // Rendered in the block's preview gallery right below; show a quiet inline chip if mixed with text
        const { url, localPath, pathLabel } = resolveImageUrl(node.src, resolveLocalImageUrl)
        if (!url && localPath === null) {
          return (
            <code key={key} className="hb-chat-md__inline-code" title={pathLabel}>
              {node.alt}
            </code>
          )
        }
        return (
          <button
            key={key}
            type="button"
            className="hb-chat-md__file-link"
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
        if (localPath !== null) {
          if (isImageHref(node.href)) {
            const { url } = resolveImageUrl(node.href, resolveLocalImageUrl)
            return (
              <button
                key={key}
                type="button"
                className="hb-chat-md__file-link"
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
            <code key={key} className="hb-chat-md__inline-code" title={localPath}>
              {renderInlines(node.label, key, resolveLocalImageUrl, onZoom)}
            </code>
          )
        }

        return (
          <a
            key={key}
            className="hb-chat-md__link"
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
          >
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
            {showCursorHere ? <span className="hb-chat-md__cursor" aria-hidden="true" /> : null}
          </>
        )
        if (block.level === 1) return <h1 key={key} className="hb-chat-md__h1">{children}</h1>
        if (block.level === 2) return <h2 key={key} className="hb-chat-md__h2">{children}</h2>
        if (block.level === 3) return <h3 key={key} className="hb-chat-md__h3">{children}</h3>
        return <h4 key={key} className="hb-chat-md__h4">{children}</h4>
      }

      case 'paragraph': {
        const previewImages = collectPreviewableImages(block.inlines)
        const onlyImageNodes =
          block.inlines.length > 0 &&
          block.inlines.every((n) => n.type === 'image' || (n.type === 'text' && n.value.trim() === ''))
        return (
          <Fragment key={key}>
            {!onlyImageNodes ? (
              <p className="hb-chat-md__p">
                {renderInlines(block.inlines, key, resolveLocalImageUrl, onZoom)}
                {showCursorHere ? <span className="hb-chat-md__cursor" aria-hidden="true" /> : null}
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
            {showCursorHere ? <span className="hb-chat-md__cursor" aria-hidden="true" /> : null}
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
                {isLastItem ? <span className="hb-chat-md__cursor" aria-hidden="true" /> : null}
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
            <ol
              key={key}
              className="hb-chat-md__ol"
              start={block.start !== 1 ? block.start : undefined}
            >
              {listItems}
            </ol>
          )
        }
        return (
          <ul key={key} className="hb-chat-md__ul">
            {listItems}
          </ul>
        )
      }

      case 'blockquote':
        return (
          <blockquote key={key} className="hb-chat-md__quote">
            {renderBlocks(block.blocks, `${key}-q`, resolveLocalImageUrl, onZoom, showCursorHere)}
          </blockquote>
        )

      case 'table':
        return (
          <Fragment key={key}>
            <div className="hb-chat-md__table-wrap">
              <table className="hb-chat-md__table">
                <thead>
                  <tr>
                    {block.headers.map((header, colIdx) => (
                      <th
                        key={`${key}-th-${colIdx}`}
                        style={
                          block.alignments[colIdx]
                            ? { textAlign: block.alignments[colIdx]! }
                            : undefined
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
                            block.alignments[colIdx]
                              ? { textAlign: block.alignments[colIdx]! }
                              : undefined
                          }
                        >
                          {renderInlines(
                            cell,
                            `${key}-td-${rowIdx}-${colIdx}`,
                            resolveLocalImageUrl,
                            onZoom
                          )}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {showCursorHere ? <span className="hb-chat-md__cursor" aria-hidden="true" /> : null}
          </Fragment>
        )

      case 'hr':
        return (
          <Fragment key={key}>
            <hr className="hb-chat-md__hr" />
            {showCursorHere ? <span className="hb-chat-md__cursor" aria-hidden="true" /> : null}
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
  const rawSrc = lightboxImage?.localPath ?? lightboxImage?.url ?? ''
  const { url, loading, failed } = useResolvedImageSource(rawSrc, resolveLocalImageUrl)
  const resolvedUrl = lightboxImage ? (lightboxImage.url ?? url) : null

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
      {lightboxImage ? (
        loading && !resolvedUrl ? (
          <div className="hb-chat-md__img-fallback" role="status">
            {t('chat.imagePreviewLoading')}
          </div>
        ) : !resolvedUrl || failed ? (
          <div className="hb-chat-md__img-fallback" role="status">
            {t('chat.imagePreviewError', { path: lightboxImage.pathLabel })}
          </div>
        ) : (
          <div className="hb-chat-md__lightbox-stage">
            <img
              src={resolvedUrl}
              alt={lightboxImage.alt}
              className="hb-chat-md__lightbox-img"
            />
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
  resolveLocalImageUrl,
  loadLocalImageUrl
}: MarkdownContentProps) {
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null)
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content])

  if (blocks.length === 0) {
    return streaming ? (
      <div className="hb-chat-md">
        <span className="hb-chat-md__cursor" aria-hidden="true" />
      </div>
    ) : null
  }

  return (
    <LocalImageLoader.Provider value={loadLocalImageUrl}>
      <div className="hb-chat-md">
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
  )
}
