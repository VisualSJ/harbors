import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { AgentEventEnvelope, SessionRecord } from '../../contracts/index.js'
import { createHubWebHost } from '../../hub/index.js'
import { createResources } from '../../server/bootstrap/internal/resources.js'
import { startWsTransport } from '../../server/transport-ws/index.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

describe('SEC-11 Local Surface & HTTP Security Hardening (M1)', () => {
  it('/api/local-image enforces Bearer-only auth, realpath root confinement, and SVG sandbox headers', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'hb-sec11-img-'))
    onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }))

    const harborHome = path.join(tempDir, 'harbor-home')
    const workspaceDir = path.join(tempDir, 'workspace')
    const attachmentsDir = path.join(harborHome, 'data', 'chat-attachments')
    const assetsDir = path.join(harborHome, 'data', 'conversation-assets')
    const harborConfigDir = path.join(harborHome, 'config')
    const outsideDir = path.join(tempDir, 'outside')
    for (const dir of [workspaceDir, attachmentsDir, assetsDir, harborConfigDir, outsideDir]) {
      mkdirSync(dir, { recursive: true })
    }

    const wsPng = path.join(workspaceDir, 'ok.png')
    const wsSvg = path.join(workspaceDir, 'vector.svg')
    const attPng = path.join(attachmentsDir, 'att.png')
    const convPng = path.join(assetsDir, 'conv.png')
    const internalHarborPng = path.join(harborConfigDir, 'internal.png')
    const secretPng = path.join(outsideDir, 'secret.png')
    const symlinkEscape = path.join(workspaceDir, 'symlink-escape.png')

    writeFileSync(wsPng, TINY_PNG)
    writeFileSync(wsSvg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    writeFileSync(attPng, TINY_PNG)
    writeFileSync(convPng, TINY_PNG)
    writeFileSync(internalHarborPng, TINY_PNG)
    writeFileSync(secretPng, TINY_PNG)
    symlinkSync(secretPng, symlinkEscape)

    const token = 'sec11-bearer-token-abcdef123456'
    const started = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      token,
      harborHome,
      getLocalImageRoots: () => [workspaceDir, attachmentsDir, assetsDir, harborConfigDir],
      handler: { onRpcRequest: async (_c, req) => ({ id: req.id, result: {} }) }
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const wsServer = started.value
    onTestFinished(async () => {
      await wsServer.close()
    })

    const baseUrl = `http://127.0.0.1:${wsServer.port}`
    const auth = { Authorization: `Bearer ${token}` }

    // Rejects ?token= query parameter authentication
    expect(
      (await fetch(`${baseUrl}/api/local-image?path=${encodeURIComponent(wsPng)}&token=${token}`)).status
    ).toBe(401)

    // Allows workspace, chat-attachments, and conversation-assets with Bearer header
    for (const allowedFile of [wsPng, attPng, convPng]) {
      const res = await fetch(`${baseUrl}/api/local-image?path=${encodeURIComponent(allowedFile)}`, {
        headers: auth
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    }

    // Blocks outside directory, harborHome internal sensitive directory, .. traversal, and symlink escape
    for (const blockedFile of [
      secretPng,
      internalHarborPng,
      path.join(workspaceDir, '..', 'outside', 'secret.png'),
      symlinkEscape
    ]) {
      const res = await fetch(`${baseUrl}/api/local-image?path=${encodeURIComponent(blockedFile)}`, {
        headers: auth
      })
      expect(res.status).toBe(403)
    }

    // Enforces CSP sandbox + nosniff + attachment on SVG responses
    const svgRes = await fetch(`${baseUrl}/api/local-image?path=${encodeURIComponent(wsSvg)}`, {
      headers: auth
    })
    expect(svgRes.status).toBe(200)
    expect(svgRes.headers.get('content-security-policy')).toContain('sandbox')
    expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(svgRes.headers.get('content-disposition')).toBe('attachment')
  })

  it('previewPage blocks dynamically listened daemon/workbench/LAN-Hub ports and cross-port redirects via redirect: manual', async () => {
    const internalDaemonPortServer = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('secret')
    })
    internalDaemonPortServer.listen(0, '127.0.0.1')
    await once(internalDaemonPortServer, 'listening')
    const internalPort = (internalDaemonPortServer.address() as { port: number }).port

    const redirectServer = createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${internalPort}/api/local-image` }).end()
    })
    redirectServer.listen(0, '127.0.0.1')
    await once(redirectServer, 'listening')
    const redirectPort = (redirectServer.address() as { port: number }).port

    onTestFinished(() => {
      internalDaemonPortServer.close()
      internalDaemonPortServer.closeAllConnections()
      redirectServer.close()
      redirectServer.closeAllConnections()
    })

    const root = mkdtempSync(path.join(tmpdir(), 'hb-sec11-ssrf-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const cwd = path.join(root, 'repo')
    mkdirSync(cwd, { recursive: true })

    const internalUrl = `http://127.0.0.1:${internalPort}/index.html`
    const redirectUrl = `http://127.0.0.1:${redirectPort}/hop`
    const resources = createResources({
      dir: path.join(root, 'assets'),
      roots: () => [cwd],
      blockedPorts: () => [internalPort],
      session: (id) => (id === 's' ? ({ cwd } as SessionRecord) : undefined),
      history: () => [
        {
          sessionId: 's',
          event: {
            type: 'message.delta',
            turnId: 't',
            messageId: 'm',
            role: 'assistant',
            delta: `[a](${internalUrl}) [b](${redirectUrl})`
          }
        } as AgentEventEnvelope
      ]
    })

    await expect(resources.load({ sessionId: 's', turnId: 't', path: internalUrl, offset: 0 })).rejects.toThrow()
    await expect(resources.load({ sessionId: 's', turnId: 't', path: redirectUrl, offset: 0 })).rejects.toThrow()
  })

  it('Hub web-host rejects malformed percent-encoded paths with 400 and serves exact-host CSP + HSTS on TLS', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'hb-sec11-webhost-'))
    onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }))
    writeFileSync(path.join(tempDir, 'index.html'), '<!doctype html><html><head></head><body></body></html>')

    const mockCall = (hostObj: ReturnType<typeof createHubWebHost>, url: string, hostHeader: string, encrypted = false) => {
      const headers = new Map<string, string>()
      let status = 0
      const req = {
        url,
        method: 'GET',
        headers: { host: hostHeader },
        socket: { encrypted }
      } as unknown as IncomingMessage
      const res = {
        setHeader(k: string, v: string) {
          headers.set(k.toLowerCase(), String(v))
        },
        writeHead(code: number) {
          status = code
          return res
        },
        end() {}
      } as unknown as ServerResponse
      hostObj.handleRequest(req, res)
      return { status, headers }
    }

    const plainHost = createHubWebHost(tempDir)
    const malformed = mockCall(plainHost, '/%ZZ%E0%A4%A', '127.0.0.1:8787')
    expect(malformed.status).toBe(400)

    const injectedHost = mockCall(plainHost, '/', 'evil.com; script-src *')
    expect(injectedHost.headers.get('content-security-policy')).toContain("connect-src 'self'; script-src 'self'")

    const tlsHost = createHubWebHost(tempDir, { tls: true })
    const tlsOk = mockCall(tlsHost, '/', 'hub.example.com:8443', true)
    expect(tlsOk.status).toBe(200)
    expect(tlsOk.headers.get('strict-transport-security')).toContain('max-age=31536000')
    expect(tlsOk.headers.get('content-security-policy')).toContain("connect-src 'self' wss://hub.example.com:8443")
    expect(tlsOk.headers.get('permissions-policy')).toContain('camera=()')
  })
})
