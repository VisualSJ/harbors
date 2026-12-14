import {
  CHAT_ATTACHMENT_LIMITS as limits, CHAT_FILE_EXTENSIONS, CHAT_IMAGE_TYPES, CHAT_TEXT_TYPES,
  type DraftAttachment, type SessionAttachmentCapabilities
} from '../../state-agents/index.js'
import type { TranslatorFn } from '../../design-system/index.js'

const extensions = new Set<string>(CHAT_FILE_EXTENSIONS)
const images = new Set<string>(CHAT_IMAGE_TYPES)
const text = new Set<string>(CHAT_TEXT_TYPES)

export function attachmentAccept(caps: SessionAttachmentCapabilities) {
  return [
    ...(caps.images ? CHAT_IMAGE_TYPES : []),
    ...(caps.files ? CHAT_FILE_EXTENSIONS.map(ext => '.' + ext) : [])
  ].join(',')
}

export function clipboardFiles(data: DataTransfer) {
  return Array.from(data.items).flatMap(item => {
    const file = item.kind === 'file' && item.getAsFile()
    return file ? [file] : []
  })
}

export function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  return bytes < 1024 ** 2 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1024 ** 2).toFixed(1) + ' MiB'
}

export function validateAttachment(
  file: File, drafts: readonly DraftAttachment[], caps: SessionAttachmentCapabilities, t: TranslatorFn
) {
  const ext = file.name.split('.').pop()!.toLowerCase()
  const generic = !file.type || file.type === 'application/octet-stream'
  const imageName = /\.(png|jpe?g|webp)$/i.test(file.name)
  const image = file.type.startsWith('image/') || imageName
  if (image && !caps.images) return t('chat.noImages')
  if (!image && !caps.files) return t('chat.noFiles')
  const validType = image
    ? images.has(file.type) || (generic && imageName)
    : file.name.includes('.') && extensions.has(ext) &&
      (generic || (ext === 'pdf' ? file.type === 'application/pdf' : text.has(file.type)))
  if (!file.size || !validType) return t('chat.attachmentType')
  if (drafts.length >= limits.count) return t('chat.attachmentCount', { count: limits.count })
  const max = image ? limits.image : limits.file
  if (file.size > max) return t('chat.attachmentSize', { size: max / 1024 ** 2 })
  if (drafts.reduce((sum, d) => sum + d.file.size, file.size) > limits.total) {
    return t('chat.attachmentTotal', { size: limits.total / 1024 ** 2 })
  }
  return { image }
}
