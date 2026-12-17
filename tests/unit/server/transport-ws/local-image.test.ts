import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startWsTransport, type WsTransportServer } from '../../../../server/transport-ws/index.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

describe('ws-transport local image preview endpoint', () => {
  let server: WsTransportServer | null = null
  let tempDir: string | null = null

  afterEach(async () => {
    if (server) {
      await server.close()
      server = null
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true })
      tempDir = null
    }
  })

  it('requires valid token, restricts to image files, and serves real PNG bytes safely', async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'harbor-img-test-'))
    const pngPath = path.join(tempDir, 'preview.png')
    const txtPath = path.join(tempDir, 'secret.txt')
    writeFileSync(pngPath, TINY_PNG)
    writeFileSync(txtPath, 'top-secret')

    const token = 'test-secret-token-1234567890'
    const started = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      token,
      handler: {
        async onRpcRequest(_conn, req) {
          return { id: req.id, result: {} }
        }
      }
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    server = started.value

    const baseUrl = `http://127.0.0.1:${server.port}`

    // 1. Missing or wrong token -> 401
    const unauth = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(pngPath)}&token=wrong`
    )
    expect(unauth.status).toBe(401)

    // 2. Non-image file -> 403
    const forbidden = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(txtPath)}&token=${token}`
    )
    expect(forbidden.status).toBe(403)

    // 3. Valid PNG with valid token -> 200 with exact bytes & nosniff
    const okRes = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(pngPath)}&token=${token}`
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('content-type')).toBe('image/png')
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff')
    const bytes = Buffer.from(await okRes.arrayBuffer())
    expect(bytes.equals(TINY_PNG)).toBe(true)

    // 4. Missing image file -> 404
    const notFound = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(path.join(tempDir, 'missing.png'))}&token=${token}`
    )
    expect(notFound.status).toBe(404)
  })
})
