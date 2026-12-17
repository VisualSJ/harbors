import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { CHAT_ATTACHMENT_LIMITS as limits, type SessionRecord } from '@harbor/contracts'
import { createSqliteStorage } from '../../../../core/storage/index.js'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-chat-'))
  const db = createSqliteStorage(join(dir, 'state.db'))
  const session: SessionRecord = {
    sessionId: 'a', workspaceId: 'w', title: 'chat', cwd: dir, agentMode: 'structured',
    agentKind: 'codex', status: 'idle', cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
  }
  db.upsertSession(session)
  db.upsertSession({ ...session, sessionId: 'b' })
  onTestFinished(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, db, session, store: db.attachments }
}

it('sniffs images and PDFs, filters unsafe text and enforces size and ownership', () => {
  const { store } = fixture()
  for (const [hex, mimeType] of [
    ['89504e470d0a1a0a', 'image/png'], ['ffd8ff', 'image/jpeg'], ['524946460000000057454250', 'image/webp']
  ] as const) {
    const meta = store.save('a', 'wrong.txt', 'text/plain', Buffer.from(hex, 'hex'))!
    expect(meta).toMatchObject({ kind: 'image', mimeType })
    expect(store.read('b', meta.id)).toBeUndefined()
    expect(store.read('a', meta.id)?.meta).toEqual(meta)
  }
  for (const name of ['a.exe', 'a.zip', 'a.svg', 'a.html', 'a.pdf', '../a.txt', 'a.png'])
    expect(store.save('a', name, '', Buffer.from('fake'))).toBeUndefined()
  for (const body of ['<svg/>', '<html>', 'MZabc', 'PK\x03\x04', '\0'])
    expect(store.save('a', 'a.txt', '', Buffer.from(body))).toBeUndefined()
  expect(store.save('a', 'a.md', 'text/html', Buffer.from('text'))).toBeUndefined()
  expect(store.save('a', 'a.pdf', '', Buffer.from('%PDF-1.7'))?.mimeType).toBe('application/pdf')
  const image = Buffer.alloc(limits.image + 1)
  image.write('ffd8ff', 'hex')
  expect(store.save('a', 'a.jpg', '', image)).toBeUndefined()
  expect(store.save('a', 'a.jpg', '', image.subarray(1))).toBeUndefined()
  expect(store.save('a', 'a.jpg', '', image.subarray(0, limits.image))).toBeDefined()
  const text = Buffer.alloc(limits.file + 1, 65)
  expect(store.save('a', 'a.txt', '', text)).toBeUndefined()
  const ids = ['a.md', 'a.py'].map(name => store.save('a', name, '', text.subarray(1))!.id)
  const extra = store.save('a', 'x.csv', '', Buffer.from('a'))!
  expect(store.acquire('a', [...ids, extra.id])).toBeUndefined()
  expect(store.acquire('a', ids)?.attachments).toHaveLength(2)
})

it('checks private permissions, tampering, symlinks and traversal before reading', () => {
  const { dir, store } = fixture()
  const { id } = store.save('a', 'input.txt', '', Buffer.from('ok'))!
  const path = join(dir, 'chat-attachments', 'a', id)
  expect(statSync(store.directory('a')).mode & 0o777).toBe(0o700)
  expect(statSync(path).mode & 0o777).toBe(0o400)
  expect(() => store.directory('..')).toThrow()
  chmodSync(path, 0o600)
  writeFileSync(path, 'no')
  expect(store.read('a', id)).toBeUndefined()
  unlinkSync(path)
  writeFileSync(join(dir, id), 'ok')
  symlinkSync(join(dir, id), path)
  expect(store.read('a', id)).toBeUndefined()
  symlinkSync(dir, join(dir, 'chat-attachments', 'b'))
  expect(() => store.directory('b')).toThrow()
  store.removeDirectory('b')
  expect(existsSync(join(dir, id))).toBe(true)
})

it('retains pending and referenced files through cleanup and archive until permanent deletion', () => {
  const { db, store, session } = fixture()
  const save = () => store.save('a', 'a.json', 'application/json', Buffer.from('{}'))!.id
  const before = Date.now()
  const keep = save()
  const retry = save()
  const dir = store.directory('a')
  store.cleanup(before + 86400000)
  const batch = store.acquire('a', [keep])!
  const failed = store.acquire('a', [retry])!
  failed.finish(false)
  expect(existsSync(failed.attachments[0]!.path)).toBe(false)
  expect(store.read('a', retry)).toBeDefined()
  store.cleanup(Date.now() + 86400001)
  expect(store.read('a', retry)).toBeUndefined()
  expect(existsSync(join(dir, retry))).toBe(false)
  const copy = batch.attachments[0]!.path
  expect(copy).toBe(join(store.inputDirectory('a'), keep))
  expect(statSync(copy).mode & 0o777).toBe(0o400)
  unlinkSync(copy)
  writeFileSync(copy, 'modified copy')
  expect(store.read('a', keep)?.bytes.toString()).toBe('{}')
  batch.finish(true)
  store.cleanup(Date.now() + 172800000)
  expect(() => db.deleteSession('a')).toThrow()
  db.upsertSession({ ...session, status: 'dormant', management: 'archived' })
  expect(store.read('a', keep)).toBeDefined()
  expect(store.isActive('a')).toBe(false)
  db.deleteSession('a')
  expect(existsSync(dir)).toBe(false)
  expect(existsSync(copy)).toBe(false)
  expect(store.read('a', keep)).toBeUndefined()
})

it('replays legacy turns and metadata but filters malformed or private fields', () => {
  const { db, store } = fixture()
  const meta = store.save('a', 'a.txt', '', Buffer.from('ok'))!
  const turn = { type: 'turn.started', turnId: 't' } as const
  const events = [turn, { ...turn, attachments: [meta] }, { ...turn, attachments: [{ ...meta, path: '/private' }] },
    { ...turn, attachments: [{ ...meta, size: -1 }] }]
  events.forEach((event, i) => db.appendAgentEvent({
    event, sessionId: 'a', workspaceId: 'w', seq: i + 1, timestampMs: 1
  }))
  expect(db.listAgentEvents('a').map(e => e.event)).toEqual(events.slice(0, 2))
})
