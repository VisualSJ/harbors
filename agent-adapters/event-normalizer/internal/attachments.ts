import { isUtf8 } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import {
  CHAT_ATTACHMENT_LIMITS,
  createHarborError,
  err,
  ok,
  type AgentEvent,
  type ChatAttachmentMeta,
  type ResolvedChatAttachment,
  type Result
} from '@harbor/contracts'
import { asRecord } from './normalizer.js'

export function toPublicAttachments(attachments: readonly ResolvedChatAttachment[]): ChatAttachmentMeta[] {
  return attachments.map(({ id, name, mimeType, size, kind }) => ({ id, name, mimeType, size, kind }))
}

export function publicTurn(
  content: string,
  attachments?: readonly ResolvedChatAttachment[],
  clientMessageId?: string
) {
  return {
    userPrompt: content,
    ...(attachments?.length ? { attachments: toPublicAttachments(attachments) } : {}),
    ...(clientMessageId ? { clientMessageId } : {})
  }
}

// Publish the start before writing: a fast CLI can respond during the write.
// If the transport rejects it, close this turn and allow the draft to be retried.
export async function writeTurn(
  write: () => Promise<Result<void>>, emit: (event: AgentEvent) => void, turnId: string
): Promise<Result<void>> {
  let result: Result<void>
  try { result = await write() }
  catch { result = err(createHarborError('UNAVAILABLE', 'Agent input unavailable')) }
  if (!result.ok) {
    emit({ type: 'turn.finished', turnId, outcome: 'failed', errorMessage: result.error.message })
    emit({ type: 'session.status', status: 'idle' })
  }
  return result
}

type AttachmentContent =
  | { type: 'image'; data: string; attachment: ResolvedChatAttachment }
  | { type: 'text'; text: string; attachment: ResolvedChatAttachment }
  | { type: 'link'; attachment: ResolvedChatAttachment }

export async function readAttachments(
  attachments: readonly ResolvedChatAttachment[]
): Promise<Result<AttachmentContent[]>> {
  const items: AttachmentContent[] = []
  for (const attachment of attachments) {
    const { kind, path, mimeType, size } = attachment
    try {
      if (kind === 'image') {
        items.push({ type: 'image', attachment, data: (await readFile(path)).toString('base64') })
        continue
      }
      if (mimeType !== 'application/pdf' && size <= CHAT_ATTACHMENT_LIMITS.inlineText) {
        const bytes = await readFile(path)
        if (bytes.length <= CHAT_ATTACHMENT_LIMITS.inlineText && !bytes.includes(0) && isUtf8(bytes)) {
          items.push({ type: 'text', attachment, text: bytes.toString('utf8') })
          continue
        }
      }
      items.push({ type: 'link', attachment })
    } catch {
      return err(createHarborError('UNAVAILABLE', 'Could not read attachment: ' + attachment.name))
    }
  }
  return ok(items)
}

export function attachmentText(item: Exclude<AttachmentContent, { type: 'image' }>, tool?: 'Read') {
  const { name, mimeType, path } = item.attachment
  if (item.type === 'text') return `File: ${name} (${mimeType})\n${item.text}`
  return `${tool ? 'Use the Read tool to read' : 'Read'} ${name} at: ${path}`
}

export const attachmentPrompt = 'Please review the attached files.'

export function acpPromptCapabilities(agentCapabilities: unknown) {
  const caps = asRecord(asRecord(agentCapabilities)?.promptCapabilities)
  return { image: caps?.image === true, embeddedContext: caps?.embeddedContext === true }
}

export async function buildAcpPrompt(
  content: string,
  attachments: readonly ResolvedChatAttachment[],
  capabilities: ReturnType<typeof acpPromptCapabilities>
): Promise<Result<Record<string, unknown>[]>> {
  if (!capabilities.image && attachments.some(a => a.kind === 'image')) {
    return err(createHarborError('INVALID_ARGUMENT', 'This ACP agent does not support image prompts'))
  }
  const items = await readAttachments(attachments)
  if (!items.ok) return items
  const prompt: Record<string, unknown>[] = [
    { type: 'text', text: content.trim() || !attachments.length ? content : attachmentPrompt }
  ]
  for (const item of items.value) {
    const { path, name, mimeType, size } = item.attachment
    if (item.type === 'image') {
      prompt.push({ type: 'image', data: item.data, mimeType })
    } else if (item.type === 'text' && capabilities.embeddedContext) {
      prompt.push({ type: 'resource', resource: { uri: pathToFileURL(path).href, mimeType, text: item.text } })
    } else {
      if (item.type === 'link') {
        prompt.push({ type: 'resource_link', uri: pathToFileURL(path).href, name, mimeType, size })
      }
      prompt.push({ type: 'text', text: attachmentText(item) })
    }
  }
  return ok(prompt)
}
