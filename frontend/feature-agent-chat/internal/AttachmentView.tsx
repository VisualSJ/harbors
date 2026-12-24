import { useEffect, useRef, useState } from 'react'
import {
  CloseIcon, DownloadIcon, FileTextIcon, Modal, RotateCcwIcon, useOverlayHistory, useT
} from '../../design-system/index.js'
import { CHAT_ATTACHMENT_LIMITS, useAgentsStore, type ChatAttachmentMeta, type DraftAttachment } from '../../state-agents/index.js'
import { sizeLabel } from './attachments.js'

function useBlobUrl(blob?: Blob) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (!blob) return setUrl(undefined)
    const src = URL.createObjectURL(blob)
    setUrl(src)
    return () => URL.revokeObjectURL(src)
  }, [blob])
  return blob ? url : undefined
}

function uploadError(status?: number) {
  switch (status) {
    case 400: return 'chat.uploadInvalid'
    case 401:
    case 403: return 'chat.uploadAuth'
    case 404: return 'chat.uploadSession'
    case 413: return 'chat.uploadLarge'
    case 429: return 'chat.uploadBusy'
    default: return status && status >= 500 ? 'chat.uploadServer' : 'chat.uploadFailed'
  }
}

export function DraftChip({ item, onRemove, onRetry }: {
  item: DraftAttachment
  onRemove: () => void
  onRetry?: () => void
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  useOverlayHistory(open, () => {
    setOpen(false)
    return true
  })
  const pathOnly = item.meta?.kind === 'file' &&
    (item.meta.mimeType === 'application/pdf' || item.meta.size > CHAT_ATTACHMENT_LIMITS.inlineText)
  const url = useBlobUrl(item.image ? item.file : undefined)
  useEffect(() => {
    if (!url && open) setOpen(false)
  }, [url, open])
  const info = (
    <>
      {url ? <img alt={item.file.name} src={url} /> : <FileTextIcon size={18} />}
      <span>
        <strong title={item.file.name}>{item.file.name}</strong>
        {item.status === 'ready' ? sizeLabel(item.file.size)
          : t(item.status === 'error' ? uploadError(item.httpStatus) : 'chat.uploading')}
        {pathOnly && ' · ' + t('chat.attachmentPath')}
      </span>
    </>
  )
  return (
    <>
      <div className="hb-chat__chip" data-status={item.status}>
        {url ? (
          <button
            type="button"
            className="hb-chat__chip-preview"
            title={t('chat.previewImage')}
            onClick={() => setOpen(true)}
          >
            {info}
          </button>
        ) : (
          info
        )}
        {item.status === 'error' && onRetry && (
          <button type="button" aria-label={t('chat.retryUpload')} onClick={onRetry}>
            <RotateCcwIcon size={16} />
          </button>
        )}
        <button type="button" aria-label={t('common.remove')} onClick={onRemove}>
          <CloseIcon size={16} />
        </button>
      </div>
      {url && (
        <Modal size="lg" title={item.file.name} open={open} onClose={() => setOpen(false)}>
          <img className="hb-chat__preview" src={url} alt={item.file.name} />
        </Modal>
      )}
    </>
  )
}

export function TurnAttachment({ sessionId, item }: { sessionId: string; item: ChatAttachmentMeta }) {
  const t = useT()
  const load = useAgentsStore(s => s.loadAttachmentBlob)
  const thumbnail = useRef<HTMLButtonElement>(null)
  const [visible, setVisible] = useState(false)
  const [blob, setBlob] = useState<Blob>()
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  useOverlayHistory(open, () => {
    setOpen(false)
    return true
  })
  const [downloading, setDownloading] = useState(false)
  const downloadRequest = useRef<AbortController | null>(null)
  const url = useBlobUrl(blob)

  useEffect(() => {
    if (item.kind === 'file') return () => downloadRequest.current?.abort()
    if (!thumbnail.current) return
    if (typeof IntersectionObserver === 'undefined') return setVisible(true)
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) setVisible(entry.isIntersecting)
    }, { rootMargin: '160px' })
    observer.observe(thumbnail.current)
    return () => observer.disconnect()
  }, [item.id, item.kind])

  const loadImage = item.kind === 'image' && (visible || open) && !failed
  useEffect(() => {
    if (!loadImage) {
      setBlob(undefined)
      return
    }
    const controller = new AbortController()
    void load(sessionId, item.id, controller.signal).then(result => {
      if (controller.signal.aborted) return
      if (result.ok) setBlob(result.value.blob)
      else setFailed(true)
    })
    return () => controller.abort()
  }, [sessionId, item.id, loadImage, load])

  async function download() {
    const controller = new AbortController()
    downloadRequest.current = controller
    setDownloading(true)
    const result = await load(sessionId, item.id, controller.signal)
    if (controller.signal.aborted) return
    setDownloading(false)
    if (!result.ok) return setFailed(true)
    setFailed(false)
    const link = document.createElement('a')
    const href = URL.createObjectURL(result.value.blob)
    link.href = href
    link.download = result.value.filename || item.name
    link.click()
    setTimeout(() => URL.revokeObjectURL(href), 1000)
  }

  const retry = <>{item.name} · {t('chat.attachmentUnavailable')} · {t('workbench.retry')}</>
  if (item.kind === 'file') {
    return (
      <button type="button" className="hb-chat__chip" title={t('chat.downloadFile')}
        disabled={downloading} onClick={download}>
        {failed ? retry : <>
          <FileTextIcon size={18} />
          <span><strong title={item.name}>{item.name}</strong>{sizeLabel(item.size)}</span>
          <DownloadIcon size={16} />
        </>}
      </button>
    )
  }
  const ready = !!url
  return (
    <>
      <button type="button" ref={thumbnail} className={failed ? 'hb-chat__missing' : 'hb-chat__thumbnail'}
        disabled={!failed && !ready} title={t(failed ? 'workbench.retry' : 'chat.previewImage')}
        onClick={() => failed ? setFailed(false) : setOpen(true)}>
        {failed ? retry : ready
          ? <img src={url} alt={item.name} onError={() => setFailed(true)} />
          : t('chat.loadingImage')}
      </button>
      <Modal size="lg" title={item.name} open={open} onClose={() => setOpen(false)}>
        <img className="hb-chat__preview" src={url} alt={item.name} />
      </Modal>
    </>
  )
}
