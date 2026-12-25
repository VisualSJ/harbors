export type ChatAttachmentKind = 'image' | 'file'
export interface ChatAttachmentRef { readonly id: string }
export interface ChatAttachmentMeta extends ChatAttachmentRef {
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly kind: ChatAttachmentKind
}
export interface ResolvedChatAttachment extends ChatAttachmentMeta { readonly path: string }
export interface SessionAttachmentCapabilities {
  readonly images: boolean
  readonly files: boolean
}

export const CHAT_ATTACHMENT_LIMITS = {
  image: 4 * 1024 * 1024,
  file: 10 * 1024 * 1024,
  count: 8,
  total: 20 * 1024 * 1024,
  inlineText: 256 * 1024
} as const
export const CHAT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
export const CHAT_FILE_EXTENSIONS = [
  'txt', 'log', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'pdf', 'yaml', 'yml', 'toml',
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'rb', 'rs', 'go', 'c', 'cpp', 'h', 'hpp',
  'java', 'kt', 'swift', 'cs', 'php', 'sh', 'sql', 'css', 'vue', 'scala', 'lua', 'dart'
] as const

export function defaultAttachmentCapabilities(
  kind?: string | null,
  manifestCaps?: SessionAttachmentCapabilities | null
): SessionAttachmentCapabilities {
  if (
    manifestCaps &&
    typeof manifestCaps.images === 'boolean' &&
    typeof manifestCaps.files === 'boolean'
  ) {
    return { images: manifestCaps.images, files: manifestCaps.files }
  }
  const images = kind === 'codex' || kind === 'claude' || kind === 'antigravity'
  return { images, files: images || kind === 'acp' }
}

export const CHAT_TEXT_TYPES = [
  'text/plain', 'text/markdown', 'text/csv', 'text/tab-separated-values', 'text/javascript',
  'text/typescript', 'text/css', 'application/json', 'application/javascript', 'application/sql',
  'application/yaml', 'text/yaml', 'application/x-yaml', 'application/x-sh', 'text/x-python',
  'text/x-c', 'text/x-c++src', 'text/x-java-source', 'text/x-go', 'text/x-rust'
] as const

export interface QueuedMessage {
  id: string
  content: string
  attachments: ChatAttachmentMeta[]
  clientMessageId?: string
}

export interface SessionQueue {
  version: number
  items: QueuedMessage[]
  sending?: string
  paused?: 'stopped' | 'failed' | 'unknown' | 'changed'
}

export interface SessionQueueSnapshot extends SessionQueue {
  turn: number
}
