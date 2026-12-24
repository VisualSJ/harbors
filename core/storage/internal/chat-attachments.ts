import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs'
import { open as openAsync, rename as renameAsync, unlink as unlinkAsync } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  CHAT_ATTACHMENT_LIMITS as limits, CHAT_FILE_EXTENSIONS, CHAT_IMAGE_TYPES, CHAT_TEXT_TYPES,
  type ChatAttachmentMeta, type ResolvedChatAttachment
} from '@harbor/contracts'

const safeId = /^[a-zA-Z0-9_-]{1,128}$/
const files = new Set<string>(CHAT_FILE_EXTENSIONS)
const textTypes = new Set<string>(CHAT_TEXT_TYPES)
const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex')

export function chatImageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(pngHeader)) return CHAT_IMAGE_TYPES[0]
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return CHAT_IMAGE_TYPES[1]
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
    return CHAT_IMAGE_TYPES[2]
}

function classify(id: string, name: string, type: string, bytes: Buffer): ChatAttachmentMeta | undefined {
  if (!name.trim() || Buffer.byteLength(name) > 255 || /[\x00-\x1f\x7f/\\]/.test(name)) return
  const size = bytes.length
  if (!size || size > limits.file) return
  const image = chatImageType(bytes)
  if (image) return size <= limits.image ? { id, name, size, kind: 'image', mimeType: image } : undefined
  const ext = extname(name).slice(1).toLowerCase()
  if (!files.has(ext)) return
  const mime = type.split(';')[0]!.trim().toLowerCase()
  const generic = !mime || mime === 'application/octet-stream'
  if (ext === 'pdf') {
    if ((!generic && mime !== 'application/pdf') || bytes.toString('latin1', 0, 5) !== '%PDF-') return
    return { id, name, size, kind: 'file', mimeType: 'application/pdf' }
  }
  if ((!generic && !textTypes.has(mime)) || bytes.includes(0)) return
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return }
  if (/^(MZ|PK\x03\x04|\x7fELF)|^\s*(?:<\?xml[^>]*>\s*)?<(?:!doctype\s+html|html|svg|script)\b/i.test(text)) return
  return { id, name, size, kind: 'file', mimeType: generic ? 'text/plain' : mime }
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export type ChatAttachmentStore = ReturnType<typeof createChatAttachments>

export function createChatAttachments(db: DatabaseSync, dataDir?: string, queued?: (session: string, id: string) => boolean) {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_attachments (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, name TEXT NOT NULL, mime_type TEXT NOT NULL,
    size INTEGER NOT NULL, kind TEXT NOT NULL, sha256 TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
    referenced_at_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS chat_by_session ON chat_attachments(session_id);
  CREATE INDEX IF NOT EXISTS chat_orphans ON chat_attachments(created_at_ms) WHERE referenced_at_ms IS NULL`)
  const active = db.prepare("SELECT 1 FROM sessions WHERE session_id=? AND management='active'")
  const lookup = db.prepare('SELECT * FROM chat_attachments WHERE session_id=? AND id=?')
  const mark = db.prepare('UPDATE chat_attachments SET referenced_at_ms=? WHERE session_id=? AND id=?')
  const pending = new Set<string>()

  function directory(session: string, create = true, area: 'chat-attachments' | 'chat-inputs' = 'chat-attachments') {
    if (!dataDir || !safeId.test(session)) throw new Error('Invalid attachment directory')
    const root = join(dataDir, area)
    const dir = join(root, session)
    for (const path of [root, dir]) {
      if (create) mkdirSync(path, { mode: 0o700, recursive: true })
      const stat = lstatSync(path)
      if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error('Unsafe attachment directory')
    }
    return dir
  }

  // Only published copies are visible in an adapter workspace. Never grant
  // access to the archive or expose drafts which were uploaded but not sent.
  function inputDirectory(session: string, create = true) {
    return directory(session, create, 'chat-inputs')
  }

  function isActive(session: string) {
    return safeId.test(session) && !!active.get(session)
  }

  function save(session: string, name: string, type: string, bytes: Buffer) {
    if (!isActive(session)) return
    const meta = classify(randomUUID(), name, type, bytes)
    if (!meta) return
    const path = join(directory(session), meta.id)
    const fd = openSync(path, 'wx', 0o400)
    try {
      writeFileSync(fd, bytes)
      db.prepare('INSERT INTO chat_attachments VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)')
        .run(meta.id, session, name, meta.mimeType, meta.size, meta.kind, digest(bytes), Date.now())
      return meta
    } catch (error) {
      unlinkSync(path)
      throw error
    } finally { closeSync(fd) }
  }

  function read(session: string, id: string) {
    if (!safeId.test(session) || !safeId.test(id)) return
    const row = lookup.get(session, id)
    if (!row) return
    try {
      const path = join(directory(session, false), id)
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== row.size || stat.size > limits.file) return
        const bytes = readFileSync(fd)
        if (digest(bytes) !== row.sha256) return
        const meta = classify(id, String(row.name), String(row.mime_type), bytes)
        if (!meta || meta.kind !== row.kind || meta.mimeType !== row.mime_type) return
        return { meta, path, bytes }
      } finally { closeSync(fd) }
    } catch { return }
  }

  function readMeta(session: string, id: string): ChatAttachmentMeta | undefined {
    if (!safeId.test(session) || !safeId.test(id)) return
    const row = lookup.get(session, id)
    if (!row) return
    const kind = row.kind === 'image' ? 'image' : row.kind === 'file' ? 'file' : undefined
    const size = typeof row.size === 'number' ? row.size : Number(row.size)
    if (!kind || !Number.isSafeInteger(size) || size <= 0 || size > limits.file) return
    try {
      const path = join(directory(session, false), id)
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== size) return
        return {
          id,
          name: String(row.name),
          mimeType: String(row.mime_type),
          size,
          kind
        }
      } finally {
        closeSync(fd)
      }
    } catch {
      return
    }
  }

  function explainFailure(session: string, ids: readonly string[]): 'missing' | 'in_use' | 'limit_exceeded' | 'invalid' {
    if (!isActive(session) || ids.length > limits.count || new Set(ids).size !== ids.length) return 'invalid'
    let total = 0
    for (const id of ids) {
      if (!safeId.test(id)) return 'invalid'
      if (pending.has(id)) return 'in_use'
      const meta = readMeta(session, id)
      if (!meta) return 'missing'
      total += meta.size
      if (total > limits.total) return 'limit_exceeded'
    }
    return 'missing'
  }

  function finishBatch(session: string, ids: readonly string[], sent: boolean) {
    for (const id of ids) pending.delete(id)
    for (const id of ids) {
      if (sent) mark.run(Date.now(), session, id)
      else if (lookup.get(session, id)?.referenced_at_ms === null) {
        try { rmSync(join(inputDirectory(session, false), id), { force: true }) }
        catch { console.warn('Could not clean unused chat input', id) }
      }
    }
  }

  // Keep an old upload alive while the adapter is accepting its turn.
  function acquire(session: string, ids: readonly string[]) {
    if (!isActive(session) || ids.length > limits.count || new Set(ids).size !== ids.length) return
    const inputs: { meta: ChatAttachmentMeta; bytes: Buffer }[] = []
    let total = 0
    for (const id of ids) {
      if (pending.has(id)) return
      const file = read(session, id)
      if (!file || (total += file.meta.size) > limits.total) return
      inputs.push(file)
    }
    const dir = inputDirectory(session)
    const attachments: ResolvedChatAttachment[] = []
    for (const { meta, bytes } of inputs) {
      const path = join(dir, meta.id)
      const temp = join(dir, randomUUID())
      const fd = openSync(temp, 'wx', 0o400)
      try {
        writeFileSync(fd, bytes)
        renameSync(temp, path)
      } catch (error) {
        unlinkSync(temp)
        throw error
      } finally { closeSync(fd) }
      attachments.push({ ...meta, path })
    }
    for (const id of ids) pending.add(id)
    return {
      attachments,
      finish(sent: boolean) {
        finishBatch(session, ids, sent)
      }
    }
  }

  async function acquireAsync(session: string, ids: readonly string[]) {
    if (!isActive(session) || ids.length > limits.count || new Set(ids).size !== ids.length) return
    const rows: { id: string; name: string; mimeType: string; size: number; kind: 'image' | 'file'; sha256: string }[] = []
    let total = 0
    for (const id of ids) {
      if (!safeId.test(id) || pending.has(id)) return
      const row = lookup.get(session, id)
      if (!row) return
      const size = typeof row.size === 'number' ? row.size : Number(row.size)
      const kind = row.kind === 'image' ? 'image' : row.kind === 'file' ? 'file' : undefined
      if (!kind || !Number.isSafeInteger(size) || size <= 0 || size > limits.file) return
      if ((total += size) > limits.total) return
      rows.push({
        id,
        name: String(row.name),
        mimeType: String(row.mime_type),
        size,
        kind,
        sha256: String(row.sha256)
      })
    }
    for (const id of ids) pending.add(id)
    try {
      const archiveDir = directory(session, false)
      const dir = inputDirectory(session)
      const attachments: ResolvedChatAttachment[] = []
      for (const row of rows) {
        const srcPath = join(archiveDir, row.id)
        const fh = await openAsync(srcPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        let bytes: Buffer
        try {
          const stat = await fh.stat()
          if (!stat.isFile() || stat.nlink !== 1 || stat.size !== row.size) {
            for (const id of ids) pending.delete(id)
            return
          }
          bytes = await fh.readFile()
        } finally {
          await fh.close()
        }
        if (digest(bytes) !== row.sha256) {
          for (const id of ids) pending.delete(id)
          return
        }
        const destPath = join(dir, row.id)
        const tempPath = join(dir, randomUUID())
        const outFh = await openAsync(tempPath, 'wx', 0o400)
        try {
          await outFh.writeFile(bytes)
        } catch (err) {
          await outFh.close().catch(() => {})
          await unlinkAsync(tempPath).catch(() => {})
          throw err
        }
        await outFh.close()
        try {
          await renameAsync(tempPath, destPath)
        } catch (err) {
          await unlinkAsync(tempPath).catch(() => {})
          throw err
        }
        attachments.push({
          id: row.id,
          name: row.name,
          mimeType: row.mimeType,
          size: row.size,
          kind: row.kind,
          path: destPath
        })
      }
      return {
        attachments,
        finish(sent: boolean) {
          finishBatch(session, ids, sent)
        }
      }
    } catch {
      for (const id of ids) pending.delete(id)
      return
    }
  }

  function cleanup(now = Date.now()) {
    const rows = db.prepare('SELECT session_id,id FROM chat_attachments WHERE referenced_at_ms IS NULL AND created_at_ms < ?')
      .all(now - 86400000)
    for (const row of rows) {
      const id = String(row.id)
      if (pending.has(id) || !safeId.test(id) || queued?.(String(row.session_id), id)) continue
      let removed = true
      for (const area of ['chat-inputs', 'chat-attachments'] as const) {
        try { rmSync(join(directory(String(row.session_id), false, area), id), { force: true }) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') removed = false
        }
      }
      if (!removed) {
        console.warn('Could not clean chat attachment', id)
        continue
      }
      db.prepare('DELETE FROM chat_attachments WHERE id=?').run(id)
    }
  }

  function removeDirectory(session: string) {
    if (!dataDir) return
    for (const area of ['chat-inputs', 'chat-attachments'] as const) {
      try { rmSync(directory(session, false, area), { recursive: true, force: true }) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Could not clean chat directory', session)
      }
    }
  }

  return { directory, inputDirectory, isActive, save, read, readMeta, explainFailure, acquire, acquireAsync, cleanup, removeDirectory }
}
