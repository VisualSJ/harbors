import { useEffect, useRef, useState } from 'react'
import {
  CloseIcon,
  EyeIcon,
  FileTextIcon,
  RotateCcwIcon,
  useI18n,
  useT
} from '../../design-system/index.js'
import {
  acquireMediaUrl,
  releaseMediaUrl,
  UnifiedPreviewProvider,
  usePreviewController
} from '../../markdown-renderer/index.js'
import {
  CHAT_ATTACHMENT_LIMITS,
  useAgentsStore,
  type ChatAttachmentMeta,
  type DraftAttachment
} from '../../state-agents/index.js'
import { sizeLabel } from './attachments.js'

function useBlobUrl(blob?: Blob) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (!blob) return setUrl(undefined)
    const src = acquireMediaUrl(blob)
    setUrl(src)
    return () => releaseMediaUrl(src)
  }, [blob])
  return blob ? url : undefined
}

function uploadError(status?: number) {
  switch (status) {
    case 400:
      return 'chat.uploadInvalid'
    case 401:
    case 403:
      return 'chat.uploadAuth'
    case 404:
      return 'chat.uploadSession'
    case 413:
      return 'chat.uploadLarge'
    case 429:
      return 'chat.uploadBusy'
    default:
      return status && status >= 500 ? 'chat.uploadServer' : 'chat.uploadFailed'
  }
}

function DraftChipInner({
  item,
  onRemove,
  onRetry
}: {
  readonly item: DraftAttachment
  readonly onRemove: () => void
  readonly onRetry?: () => void
}) {
  const t = useT()
  const { locale } = useI18n()
  const preview = usePreviewController()
  const pathOnly =
    item.meta?.kind === 'file' &&
    (item.meta.mimeType === 'application/pdf' || item.meta.size > CHAT_ATTACHMENT_LIMITS.inlineText)
  const url = useBlobUrl(item.image ? item.file : undefined)
  const previewTitle = item.image
    ? t('chat.previewImage')
    : locale === 'zh'
      ? '预览附件'
      : 'Preview attachment'

  const info = (
    <>
      {url ? <img alt={item.file.name} src={url} /> : <FileTextIcon size={18} />}
      <span>
        <strong title={item.file.name}>{item.file.name}</strong>
        {item.status === 'ready'
          ? sizeLabel(item.file.size)
          : t(item.status === 'error' ? uploadError(item.httpStatus) : 'chat.uploading')}
        {pathOnly && ' · ' + t('chat.attachmentPath')}
      </span>
    </>
  )

  return (
    <div className="hb-chat__chip" data-status={item.status}>
      <v-button
        type="button"
        className="hb-chat__chip-preview"
        title={previewTitle}
        onClick={() => {
          preview?.openPreview({
            source: 'attachment',
            name: item.file.name,
            mimeType: item.file.type || item.meta?.mimeType || '',
            size: item.file.size,
            blob: item.file
          })
        }}
      >
        {info}
      </v-button>
      {item.status === 'error' && onRetry && (
        <v-button type="button" aria-label={t('chat.retryUpload')} onClick={onRetry}>
          <RotateCcwIcon size={16} />
        </v-button>
      )}
      <v-button type="button" aria-label={t('common.remove')} onClick={onRemove}>
        <CloseIcon size={16} />
      </v-button>
    </div>
  )
}

export function DraftChip(props: {
  readonly item: DraftAttachment
  readonly onRemove: () => void
  readonly onRetry?: () => void
}) {
  return (
    <UnifiedPreviewProvider>
      <DraftChipInner {...props} />
    </UnifiedPreviewProvider>
  )
}

function TurnAttachmentInner({
  sessionId,
  item
}: {
  readonly sessionId: string
  readonly item: ChatAttachmentMeta
}) {
  const t = useT()
  const { locale } = useI18n()
  const preview = usePreviewController()
  const load = useAgentsStore((s) => s.loadAttachmentBlob)
  const thumbnail = useRef<HTMLElementTagNameMap['v-button']>(null)
  const [visible, setVisible] = useState(false)
  const [blob, setBlob] = useState<Blob>()
  const [failed, setFailed] = useState(false)
  const url = useBlobUrl(blob)

  useEffect(() => {
    if (item.kind === 'file') return
    if (!thumbnail.current) return
    if (typeof IntersectionObserver === 'undefined') return setVisible(true)
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setVisible(entry.isIntersecting)
      },
      { rootMargin: '160px' }
    )
    observer.observe(thumbnail.current)
    return () => observer.disconnect()
  }, [item.id, item.kind])

  const loadImage = item.kind === 'image' && visible && !failed
  useEffect(() => {
    if (!loadImage) {
      setBlob(undefined)
      return
    }
    const controller = new AbortController()
    void load(sessionId, item.id, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      if (result.ok) setBlob(result.value.blob)
      else setFailed(true)
    })
    return () => controller.abort()
  }, [sessionId, item.id, loadImage, load])

  const openUnifiedLightbox = () => {
    setFailed(false)
    preview?.openPreview({
      source: 'attachment',
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      ...(blob ? { blob } : {}),
      loadBlob: async (signal) => {
        const result = await load(sessionId, item.id, signal)
        if (!result.ok) {
          if (!signal.aborted) setFailed(true)
          throw Error(result.error.message || t('chat.attachmentUnavailable'))
        }
        if (!signal.aborted) setFailed(false)
        return {
          blob: result.value.blob,
          filename: result.value.filename || item.name
        }
      }
    })
  }

  const retry = (
    <>
      {item.name} · {t('chat.attachmentUnavailable')} · {t('workbench.retry')}
    </>
  )

  if (item.kind === 'file') {
    const fileTitle = failed
      ? t('workbench.retry')
      : locale === 'zh'
        ? '预览或下载文件'
        : 'Preview or download file'
    return (
      <v-button
        type="button"
        className="hb-chat__chip"
        title={fileTitle}
        onClick={openUnifiedLightbox}
      >
        {failed ? (
          retry
        ) : (
          <>
            <FileTextIcon size={18} />
            <span>
              <strong title={item.name}>{item.name}</strong>
              {sizeLabel(item.size)}
            </span>
            <EyeIcon size={15} />
          </>
        )}
      </v-button>
    )
  }

  const ready = Boolean(url)
  return (
    <v-button
      type="button"
      ref={thumbnail}
      className={failed ? 'hb-chat__missing' : 'hb-chat__thumbnail'}
      disabled={!failed && !ready}
      title={t(failed ? 'workbench.retry' : 'chat.previewImage')}
      onClick={() => (failed ? setFailed(false) : openUnifiedLightbox())}
    >
      {failed ? (
        retry
      ) : ready ? (
        <img src={url} alt={item.name} onError={() => setFailed(true)} />
      ) : (
        t('chat.loadingImage')
      )}
    </v-button>
  )
}

export function TurnAttachment(props: {
  readonly sessionId: string
  readonly item: ChatAttachmentMeta
}) {
  return (
    <UnifiedPreviewProvider>
      <TurnAttachmentInner {...props} />
    </UnifiedPreviewProvider>
  )
}
