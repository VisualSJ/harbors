import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startWsTransport, type WsTransportServer } from '../../../../server/transport-ws/index.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

const EVIL_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  'utf8'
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

  it('requires authenticated loopback POST and known actions before invoking the local handler', async () => {
    const calls: string[] = []
    const token = 'local-actions-test-token-123456789'
    const result = await startWsTransport({
      host: '127.0.0.1', port: 0, token,
      localResourceAction: async (query, action) => { calls.push(action + ':' + query.path) },
      handler: { async onRpcRequest(_conn, req) { return { id: req.id, result: {} } } }
    })
    if (!result.ok) throw Error('server failed to start')
    server = result.value
    const endpoint = 'http://127.0.0.1:' + server.port + '/api/local-resource'
    const headers = { Authorization: 'Bearer ' + token }
    const body = new URLSearchParams({sessionId:'s', turnId:'t', action:'reveal', path:'./模型 (1).glb'})
    expect((await fetch(endpoint, {headers})).status).toBe(405)
    expect((await fetch(endpoint, {method:'POST', body})).status).toBe(401)
    expect((await fetch(endpoint, {method:'POST', body, headers})).status).toBe(204)
    body.set('action', 'other')
    expect((await fetch(endpoint, {method:'POST', body, headers})).status).toBe(400)
    expect(calls).toEqual(['reveal:./模型 (1).glb'])
  })

  it('returns structured JSON error details and proper HTTP status from /api/local-resource', async () => {
    const token = 'local-actions-err-token-123456789'
    const result = await startWsTransport({
      host: '127.0.0.1', port: 0, token,
      localResourceAction: async (query) => {
        if (query.path.includes('missing')) {
          throw Object.assign(Error('原文件不存在，请检查文件是否已被移动或删除'), {
            name: 'ResourceError',
            resourceCode: 'NOT_FOUND'
          })
        }
        throw Object.assign(Error('出于安全限制，不允许直接用默认应用打开可执行文件、脚本或安装包'), {
          name: 'ResourceError',
          resourceCode: 'BLOCKED_OPEN'
        })
      },
      handler: { async onRpcRequest(_conn, req) { return { id: req.id, result: {} } } }
    })
    if (!result.ok) throw Error('server failed to start')
    server = result.value
    const endpoint = 'http://127.0.0.1:' + server.port + '/api/local-resource'
    const headers = { Authorization: 'Bearer ' + token }

    const missingRes = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: new URLSearchParams({ sessionId: 's', turnId: 't', action: 'reveal', path: './missing.mp4' })
    })
    expect(missingRes.status).toBe(404)
    expect(await missingRes.json()).toEqual({
      error: '原文件不存在，请检查文件是否已被移动或删除',
      code: 'NOT_FOUND'
    })

    const blockedRes = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: new URLSearchParams({ sessionId: 's', turnId: 't', action: 'open', path: './run.sh' })
    })
    expect(blockedRes.status).toBe(403)
    expect(await blockedRes.json()).toEqual({
      error: '出于安全限制，不允许直接用默认应用打开可执行文件、脚本或安装包',
      code: 'BLOCKED_OPEN'
    })
  })

  it('requires Authorization Bearer header (rejects ?token=), confines reads via realpath, sandboxes SVG, and serves allowed PNG bytes safely', async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'harbor-img-test-'))
    const workspaceDir = path.join(tempDir, 'workspace')
    const attachmentsDir = path.join(tempDir, 'chat-attachments')
    const outsideDir = path.join(tempDir, 'outside')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(attachmentsDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const pngPath = path.join(workspaceDir, 'preview.png')
    const svgPath = path.join(workspaceDir, 'diagram.svg')
    const txtPath = path.join(workspaceDir, 'secret.txt')
    const attachmentPngPath = path.join(attachmentsDir, 'upload.png')
    const outsidePngPath = path.join(outsideDir, 'secret.png')
    const symlinkEscapePath = path.join(workspaceDir, 'escape.png')

    writeFileSync(pngPath, TINY_PNG)
    writeFileSync(svgPath, EVIL_SVG)
    writeFileSync(txtPath, 'top-secret')
    writeFileSync(attachmentPngPath, TINY_PNG)
    writeFileSync(outsidePngPath, TINY_PNG)
    symlinkSync(outsidePngPath, symlinkEscapePath)

    const token = 'test-secret-token-1234567890'
    const started = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      token,
      getLocalImageRoots: () => [workspaceDir, attachmentsDir],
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
    const authHeaders = { Authorization: `Bearer ${token}` }

    // 1. Missing token -> 401
    const unauth = await fetch(`${baseUrl}/api/local-image?path=${encodeURIComponent(pngPath)}`)
    expect(unauth.status).toBe(401)

    // 2. Query ?token= is strictly rejected even with the valid token (and even alongside Bearer header)
    const queryTokenOnly = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(pngPath)}&token=${token}`
    )
    expect(queryTokenOnly.status).toBe(401)

    const queryTokenWithBearer = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(pngPath)}&token=${token}`,
      { headers: authHeaders }
    )
    expect(queryTokenWithBearer.status).toBe(401)

    // 3. Non-image file -> 403
    const forbidden = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(txtPath)}`,
      { headers: authHeaders }
    )
    expect(forbidden.status).toBe(403)

    // 4. Outside allowed root, .. traversal, and symlink escape -> 403
    const outsideRes = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(outsidePngPath)}`,
      { headers: authHeaders }
    )
    expect(outsideRes.status).toBe(403)

    const traversalPath = path.join(workspaceDir, '..', 'outside', 'secret.png')
    const traversalRes = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(traversalPath)}`,
      { headers: authHeaders }
    )
    expect(traversalRes.status).toBe(403)

    const symlinkRes = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(symlinkEscapePath)}`,
      { headers: authHeaders }
    )
    expect(symlinkRes.status).toBe(403)

    // Non-existent path outside root returns 403 (does not leak existence via 404)
    const outsideMissing = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(path.join(outsideDir, 'missing.png'))}`,
      { headers: authHeaders }
    )
    expect(outsideMissing.status).toBe(403)

    // 5. Valid PNG inside registered workspace and chat-attachments -> 200 with exact bytes & nosniff
    for (const allowedPath of [pngPath, attachmentPngPath]) {
      const okRes = await fetch(
        `${baseUrl}/api/local-image?path=${encodeURIComponent(allowedPath)}`,
        { headers: authHeaders }
      )
      expect(okRes.status).toBe(200)
      expect(okRes.headers.get('content-type')).toBe('image/png')
      expect(okRes.headers.get('x-content-type-options')).toBe('nosniff')
      const bytes = Buffer.from(await okRes.arrayBuffer())
      expect(bytes.equals(TINY_PNG)).toBe(true)
    }

    // 6. SVG inside allowed root forces CSP sandbox + nosniff + attachment disposition
    const svgRes = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(svgPath)}`,
      { headers: authHeaders }
    )
    expect(svgRes.status).toBe(200)
    expect(svgRes.headers.get('content-type')).toBe('image/svg+xml')
    expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(svgRes.headers.get('content-security-policy')).toContain('sandbox')
    expect(svgRes.headers.get('content-disposition')).toBe('attachment')

    // 7. Missing image file INSIDE allowed root -> 404
    const notFound = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(path.join(workspaceDir, 'missing.png'))}`,
      { headers: authHeaders }
    )
    expect(notFound.status).toBe(404)
  })

  it('fails closed (403) when no local image roots are configured', async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'harbor-img-noroot-'))
    const pngPath = path.join(tempDir, 'preview.png')
    writeFileSync(pngPath, TINY_PNG)

    const token = 'test-secret-token-noroot'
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

    const res = await fetch(
      `http://127.0.0.1:${server.port}/api/local-image?path=${encodeURIComponent(pngPath)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    )
    expect(res.status).toBe(403)
  })
})
