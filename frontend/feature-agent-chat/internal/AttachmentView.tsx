import { useEffect, useRef, useState } from 'react'
import {
  CloseIcon, DownloadIcon, FileTextIcon, Modal, RotateCcwIcon, useT
} from '../../design-system/index.js'
import { useAgentsStore, type ChatAttachmentMeta, type DraftAttachment } from '../../state-agents/index.js'
import { sizeLabel } from './attachments.js'

function useBlobUrl(blob?: Blob) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (!blob) return
    const src = URL.createObjectURL(blob)
    setUrl(src)
    return () => URL.revokeObjectURL(src)
  }, [blob])
  return url
}

export function DraftChip({ item, onRemove, onRetry }: {
  item: DraftAttachment
  onRemove: () => void
  onRetry?: () => void
}) {
  const t = useT()
  const url = useBlobUrl(item.image ? item.file : undefined)
  return (
    <div className="hb-chat__chip" data-status={item.status}>
      {url ? <img alt="" src={url} /> : <FileTextIcon size={18} />}
      <span>
        <strong title={item.file.name}>{item.file.name}</strong>
        {item.status === 'ready' ? sizeLabel(item.file.size)
          : t(item.status === 'error' ? 'chat.uploadFailed' : 'chat.uploading')}
      </span>
      {item.status === 'error' && onRetry && (
        <button type="button" aria-label={t('chat.retryUpload')} onClick={onRetry}>
          <RotateCcwIcon size={16} />
        </button>
      )}
      <button type="button" aria-label={t('common.remove')} onClick={onRemove}>
        <CloseIcon size={16} />
      </button>
    </div>
  )
}

export function TurnAttachment({ sessionId, item }: { sessionId: string; item: ChatAttachmentMeta }) {
  const t = useT()
  const load = useAgentsStore(s => s.loadAttachmentBlob)
  const [blob, setBlob] = useState<Blob>()
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const downloadRequest = useRef<AbortController | null>(null)
  const url = useBlobUrl(blob)

  useEffect(() => {
    if (item.kind === 'file') return () => downloadRequest.current?.abort()
    const controller = new AbortController()
    void load(sessionId, item.id, controller.signal).then(result => {
      if (controller.signal.aborted) return
      if (result.ok) setBlob(result.value.blob)
      else setFailed(true)
    })
    return () => controller.abort()
  }, [sessionId, item.id, item.kind, load])

  async function download() {
    const controller = new AbortController()
    downloadRequest.current = controller
    setDownloading(true)
    const result = await load(sessionId, item.id, controller.signal)
    if (controller.signal.aborted) return
    setDownloading(false)
    if (!result.ok) return setFailed(true)
    const link = document.createElement('a')
    const href = URL.createObjectURL(result.value.blob)
    link.href = href
    link.download = result.value.filename || item.name
    link.click()
    setTimeout(() => URL.revokeObjectURL(href), 1000)
  }

  if (failed) return <span className="hb-chat__missing">{item.name} · {t('chat.attachmentUnavailable')}</span>
  if (item.kind === 'file') {
    return (
      <button type="button" className="hb-chat__chip" title={t('chat.downloadFile')}
        disabled={downloading} onClick={download}>
        <FileTextIcon size={18} />
        <span><strong title={item.name}>{item.name}</strong>{sizeLabel(item.size)}</span>
        <DownloadIcon size={16} />
      </button>
    )
  }
  if (!url) return <span>{t('chat.loadingImage')}</span>
  return (
    <>
      <button type="button" className="hb-chat__thumbnail" title={t('chat.previewImage')}
        onClick={() => setOpen(true)}>
        <img src={url} alt={item.name} onError={() => setFailed(true)} />
      </button>
      <Modal size="lg" title={item.name} open={open} onClose={() => setOpen(false)}>
        <img className="hb-chat__preview" src={url} alt={item.name} />
      </Modal>
    </>
  )
}
