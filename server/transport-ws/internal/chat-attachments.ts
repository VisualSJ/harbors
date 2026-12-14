import type { IncomingMessage, ServerResponse } from 'node:http'
import { CHAT_ATTACHMENT_LIMITS as limits } from '@harbor/contracts'
import { chatImageType, type ChatAttachmentStore } from '@harbor/core'

export async function serveChatAttachment(
  req: IncomingMessage, res: ServerResponse, store: ChatAttachmentStore | undefined,
  authorized: () => boolean
) {
  const fail = (status: number) => {
    if (!req.complete) res.setHeader('Connection', 'close')
    res.writeHead(status).end()
  }
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (!authorized()) return fail(401)
  const match = /^\/api\/sessions\/([\w-]{1,128})\/attachments(?:\/([\w-]{1,128}))?$/.exec(req.url ?? '')
  if (!store || !match) return fail(404)
  const session = match[1]!
  const id = match[2]
  if (id) {
    if (req.method !== 'GET') return fail(405)
    const file = store.read(session, id)
    if (!file) return fail(404)
    if (file.meta.kind === 'file') {
      res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" +
        encodeURIComponent(file.meta.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16)))
    }
    res.writeHead(200, { 'Content-Type': file.meta.mimeType }).end(file.bytes)
    return
  }

  if (req.method !== 'POST') return fail(405)
  if (!store.isActive(session)) return fail(404)
  const raw = req.headers['x-attachment-name']
  if (typeof raw !== 'string') return fail(400)
  let name: string
  try { name = decodeURIComponent(raw) } catch { return fail(400) }

  const chunks: Buffer[] = []
  let size = 0
  let header = Buffer.alloc(0)
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (header.length < 12) header = Buffer.concat([header, chunk.subarray(0, 12 - header.length)])
    if (size > (chatImageType(header) ? limits.image : limits.file)) return fail(413)
    chunks.push(chunk)
  }
  if (!authorized()) return fail(401)
  const meta = store.save(session, name, req.headers['content-type'] ?? '', Buffer.concat(chunks))
  if (!meta) return fail(400)
  res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify(meta))
}
