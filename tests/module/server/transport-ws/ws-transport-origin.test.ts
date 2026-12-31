import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { startWsTransport, type WsTransportServer } from '../../../../server/transport-ws/index.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

function rawHttpRequest(options: {
  port: number
  method: string
  path: string
  headers?: Record<string, string>
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks)
          })
        })
      }
    )
    req.once('error', reject)
    req.end()
  })
}

describe('ws-transport origin allowlist, non-loopback host, and CORS', () => {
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

  it('validates listen host/port/allowedOrigins fail-fast and accepts case-insensitive & :80 Host headers', async () => {
    const badHost = await startWsTransport({
      host: 'http://127.0.0.1',
      token: 'tok',
      handler: { onRpcRequest: async (_c, req) => ({ id: req.id }) }
    })
    expect(badHost).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })

    const badPort = await startWsTransport({
      host: '127.0.0.1',
      port: 70000,
      token: 'tok',
      handler: { onRpcRequest: async (_c, req) => ({ id: req.id }) }
    })
    expect(badPort).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })

    for (const badOrigin of ['https://app.example.com/', 'example.com', 'https://a.com/path']) {
      const badAllowed = await startWsTransport({
        host: '127.0.0.1',
        port: 0,
        allowedOrigins: [badOrigin],
        token: 'tok',
        handler: { onRpcRequest: async (_c, req) => ({ id: req.id }) }
      })
      expect(badAllowed).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
      if (!badAllowed.ok) {
        expect(badAllowed.error.message).toContain(badOrigin)
      }
    }

    const started = await startWsTransport({
      host: '0.0.0.0',
      port: 0,
      allowedOrigins: ['https://workbench.example.com'],
      token: 'tok',
      handler: { onRpcRequest: async (_c, req) => ({ id: req.id }) }
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    server = started.value

    // Non-loopback listener accepts valid mixed-case Host and explicit :80 Host when Origin is allowed
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      origin: 'https://workbench.example.com',
      headers: { Host: `MyDevBox.local:${server.port}` }
    })
    await once(ws, 'open')
    ws.close()

    const wsPort80 = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      origin: 'https://workbench.example.com',
      headers: { Host: 'Harbor.Example.com:80' }
    })
    await once(wsPort80, 'open')
    wsPort80.close()

    const malformedHost = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/api/local-image',
      headers: {
        Host: 'MyDevBox.local/evil',
        Origin: 'https://workbench.example.com'
      }
    })
    expect(malformedHost.status).toBe(403)

    // Loopback listener accepts uppercase LOCALHOST:80 while still rejecting non-loopback Host
    await server.close()
    server = null
    const loopbackStarted = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      allowedOrigins: ['https://workbench.example.com'],
      token: 'tok',
      handler: { onRpcRequest: async (_c, req) => ({ id: req.id }) }
    })
    expect(loopbackStarted.ok).toBe(true)
    if (!loopbackStarted.ok) return
    server = loopbackStarted.value

    const loopbackUpperWs = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      origin: 'https://workbench.example.com',
      headers: { Host: 'LOCALHOST:80' }
    })
    await once(loopbackUpperWs, 'open')
    loopbackUpperWs.close()

    const dnsRebindAttempt = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/api/local-image',
      headers: {
        Host: `evil.example.com:${server.port}`,
        Origin: 'https://workbench.example.com'
      }
    })
    expect(dnsRebindAttempt.status).toBe(403)
  })

  it('enforces Origin allowlist including exact origins, custom schemes, and opt-in file:// / null', async () => {
    const token = 'origin-secret-token'
    // 1. Default config (no allowedOrigins): rejects Origin: null and remote origins, allows loopback & no-Origin
    const defaultStarted = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      token,
      handler: { onRpcRequest: async (_c, req) => ({ id: req.id }) }
    })
    expect(defaultStarted.ok).toBe(true)
    if (!defaultStarted.ok) return
    server = defaultStarted.value

    const noOrigin = new WebSocket(server.wsUrl)
    await once(noOrigin, 'open')
    noOrigin.close()

    const loopbackOrigin = new WebSocket(server.wsUrl, { origin: 'http://localhost:4173' })
    await once(loopbackOrigin, 'open')
    loopbackOrigin.close()

    const nullOriginRejected = new WebSocket(server.wsUrl, { origin: 'null' })
    await expect(once(nullOriginRejected, 'open')).rejects.toThrow('401')

    const remoteRejected = new WebSocket(server.wsUrl, { origin: 'https://workbench.example.com' })
    await expect(once(remoteRejected, 'open')).rejects.toThrow('401')

    await server.close()
    server = null

    // 2. Explicit allowedOrigins including https, LAN http, app:// custom scheme, and file://
    const allowStarted = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      allowedOrigins: [
        'https://workbench.example.com',
        'http://192.168.1.10:4173',
        'app://harbors',
        'file://'
      ],
      token,
      handler: { onRpcRequest: async (_c, req) => ({ id: req.id }) }
    })
    expect(allowStarted.ok).toBe(true)
    if (!allowStarted.ok) return
    server = allowStarted.value

    for (const origin of [
      'https://workbench.example.com',
      'http://192.168.1.10:4173',
      'app://harbors',
      'null',
      'file://'
    ]) {
      const ws = new WebSocket(server.wsUrl, { origin })
      await once(ws, 'open')
      ws.close()
    }

    const unknownOrigin = new WebSocket(server.wsUrl, { origin: 'https://evil.example.com' })
    await expect(once(unknownOrigin, 'open')).rejects.toThrow('401')
  })

  it('handles /api/local-image CORS OPTIONS preflight and Bearer auth for allowed origins', async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'harbor-cors-img-'))
    const pngPath = path.join(tempDir, 'preview.png')
    writeFileSync(pngPath, TINY_PNG)

    const token = 'cors-bearer-token-123456'
    const started = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      allowedOrigins: ['https://workbench.example.com', 'file://'],
      getLocalImageRoots: () => [tempDir!],
      token,
      handler: { onRpcRequest: async (_c, req) => ({ id: req.id }) }
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    server = started.value

    const baseUrl = `http://127.0.0.1:${server.port}`
    const allowedOrigin = 'https://workbench.example.com'

    // 1. OPTIONS preflight without Authorization -> 204 with CORS headers
    const preflight = await fetch(`${baseUrl}/api/local-image?path=${encodeURIComponent(pngPath)}`, {
      method: 'OPTIONS',
      headers: {
        Origin: allowedOrigin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization'
      }
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe(allowedOrigin)
    expect(preflight.headers.get('access-control-allow-headers')).toBe('Authorization')
    expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS')
    expect(preflight.headers.get('vary')).toBe('Origin')

    // 2. OPTIONS from disallowed origin -> 403
    const badPreflight = await fetch(`${baseUrl}/api/local-image`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' }
    })
    expect(badPreflight.status).toBe(403)

    // 3. GET with Authorization: Bearer <token> -> 200 with CORS headers and image bytes
    const bearerRes = await fetch(`${baseUrl}/api/local-image?path=${encodeURIComponent(pngPath)}`, {
      headers: {
        Origin: allowedOrigin,
        Authorization: `Bearer ${token}`
      }
    })
    expect(bearerRes.status).toBe(200)
    expect(bearerRes.headers.get('access-control-allow-origin')).toBe(allowedOrigin)
    expect(bearerRes.headers.get('vary')).toBe('Origin')
    expect(Buffer.from(await bearerRes.arrayBuffer()).equals(TINY_PNG)).toBe(true)

    // 4. GET with Origin: null (allowed via file://) and invalid token -> 401 still includes CORS headers
    const unauthNullOrigin = await fetch(
      `${baseUrl}/api/local-image?path=${encodeURIComponent(pngPath)}`,
      {
        headers: {
          Origin: 'null',
          Authorization: 'Bearer wrong'
        }
      }
    )
    expect(unauthNullOrigin.status).toBe(401)
    expect(unauthNullOrigin.headers.get('access-control-allow-origin')).toBe('null')
  })
})
