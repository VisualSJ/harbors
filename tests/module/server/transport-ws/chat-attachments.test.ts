import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSqliteStorage } from '@harbor/core'
import { expect, it } from 'vitest'
import { startWsTransport } from '../../../../server/transport-ws/index.js'

it('authenticates binary uploads and serves only owned bytes with safe response headers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-local-'))
  const db = createSqliteStorage(join(dir, 'state.db'))
  for (const sessionId of ['one', 'two', 'old']) db.upsertSession({
    sessionId, workspaceId: 'ws', title: 'test', cwd: dir, agentKind: 'codex', agentMode: 'structured',
    management: sessionId === 'old' ? 'archived' : 'active',
    status: 'idle', cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
  })
  const token = 'local-secret'
  const started = await startWsTransport({
    attachments: db.attachments, token, handler: { onRpcRequest: async () => ({ id: 'local' }) }
  })
  if (!started.ok) throw new Error(started.error.message)
  try {
    const url = 'http://127.0.0.1:' + started.value.port + '/api/sessions/one/attachments'
    const headers = { Authorization: 'Bearer ' + token, 'X-Attachment-Name': encodeURIComponent('测试.md') }
    const post = { method: 'POST', body: 'test', headers }
    const cors = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'http://127.0.0.1:4231' } })
    expect(cors.headers.get('Access-Control-Allow-Methods')).toContain('POST')
    expect(cors.headers.get('Access-Control-Allow-Headers')).toContain('X-Attachment-Name')
    expect((await fetch(url, { method: 'POST' })).status).toBe(401)
    for (const other of ['old', 'missing', '..%2Fprivate'])
      expect((await fetch(url.replace('/one/', '/' + other + '/'), post)).status).toBe(404)
    const response = await fetch(url, post)
    expect(response.status).toBe(201)
    const meta = await response.json()
    expect(meta.name).toBe('测试.md')
    expect(meta).not.toHaveProperty('path')
    const file = url + '/' + meta.id
    expect((await fetch(file)).status).toBe(401)
    expect((await fetch(file.replace('/one/', '/two/'), { headers })).status).toBe(404)
    const download = await fetch(file, { headers })
    expect(download.headers.get('Content-Disposition')).toContain('attachment')
    expect(download.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(download.headers.get('Cache-Control')).toBe('no-store')
    expect(await download.text()).toBe('test')
    const jpeg = Buffer.from('ffd8ff', 'hex')
    const image = await fetch(url, { ...post, body: jpeg })
    const preview = await fetch(url + '/' + (await image.json()).id, { headers })
    expect(preview.headers.get('Content-Type')).toBe('image/jpeg')
    expect(Buffer.from(await preview.arrayBuffer())).toEqual(jpeg)
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(jpeg)
        controller.enqueue(Buffer.alloc(4194304))
        controller.close()
      }
    })
    const chunked = { ...post, body, duplex: 'half' }
    expect((await fetch(url, chunked)).status).toBe(413)
  } finally {
    await started.value.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
