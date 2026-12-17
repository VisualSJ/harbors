import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { CHAT_ATTACHMENT_LIMITS } from '@harbor/contracts'
import { readAttachments, toPublicAttachments, writeTurn } from '../../../../agent-adapters/event-normalizer/index.js'

it('allows only public metadata and inlines valid UTF-8 through the inclusive size limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'attachment-'))
  try {
    const meta = { id: 'a', kind: 'file' as const, name: 'a.txt', mimeType: 'text/plain', size: CHAT_ATTACHMENT_LIMITS.inlineText }
    const file = { ...meta, path: join(dir, 'private'), base64: 'secret' }
    expect(toPublicAttachments([file])).toStrictEqual([meta])
    expect(await readAttachments([file])).toMatchObject({ ok: false })
    for (const bytes of [Buffer.from([0xff]), Buffer.from([97, 0]), Buffer.alloc(meta.size + 1, 97)]) {
      writeFileSync(file.path, bytes)
      expect(await readAttachments([file])).toMatchObject({ ok: true, value: [{ type: 'link' }] })
    }
    const text = 'a'.repeat(meta.size)
    writeFileSync(file.path, text)
    expect(await readAttachments([file])).toMatchObject({ ok: true, value: [{ type: 'text', text }] })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('finishes a rejected or thrown stdin write and returns to idle', async () => {
  for (const throws of [false, true]) {
    const events: unknown[] = []
    const result = await writeTurn(async () => {
      if (throws) throw new Error('disconnected')
      return { ok: false, error: { code: 'UNAVAILABLE', message: 'offline' } }
    }, e => events.push(e), 'turn')
    expect(result.ok).toBe(false)
    expect(events).toEqual([
      expect.objectContaining({ type: 'turn.finished', turnId: 'turn', outcome: 'failed' }),
      { type: 'session.status', status: 'idle' }
    ])
  }
})
