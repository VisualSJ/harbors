import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createHubWebHost } from '../../../../hub/index.js'

function mockReqRes(
  url: string,
  method = 'GET',
  options?: { readonly host?: string; readonly encrypted?: boolean }
) {
  const headers = new Map<string, string>()
  let status = 200
  let body: Buffer | string = ''
  const req = {
    url,
    method,
    headers: options?.host ? { host: options.host } : {},
    socket: options?.encrypted ? { encrypted: true } : {}
  } as unknown as IncomingMessage
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), String(value))
    },
    writeHead(code: number) {
      status = code
      return res
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) body = chunk
    }
  } as unknown as ServerResponse
  return { req, res, headers, getStatus: () => status, getBody: () => body }
}

it('serves static PWA assets with strict CSP while blocking /integrity-manifest.json, symlinks, and /api/ routes', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hb-hub-web-'))
  onTestFinished(() => rmSync(rootDir, { recursive: true, force: true }))

  const distDir = join(rootDir, 'dist')
  mkdirSync(join(distDir, 'assets'), { recursive: true })
  writeFileSync(join(rootDir, 'outside.js'), 'secret()')
  writeFileSync(
    join(distDir, 'index.html'),
    '<!doctype html><html><head><link rel="manifest" href="./manifest.webmanifest"><script src="./theme-init.js"></script></head><body><script type="module" src="./assets/app.js"></script></body></html>'
  )
  writeFileSync(join(distDir, 'theme-init.js'), 'void 0;')
  writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log("ok")')
  symlinkSync(join(rootDir, 'outside.js'), join(distDir, 'assets', 'leak.js'))
  writeFileSync(
    join(distDir, 'manifest.webmanifest'),
    JSON.stringify({ name: 'Harbors', short_name: 'Harbors', start_url: '/', display: 'standalone' })
  )
  writeFileSync(join(distDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')

  const host = createHubWebHost(distDir)

  const html = mockReqRes('/', 'GET', { host: '192.168.1.50:8787' })
  host.handleRequest(html.req, html.res)
  expect(html.getStatus()).toBe(200)
  expect(String(html.getBody())).toContain('meta name="harbor-access" content="hub"')
  expect(String(html.getBody())).toContain('src="/theme-init.js"')
  const csp = html.headers.get('content-security-policy') ?? ''
  expect(csp).toContain("manifest-src 'self'")
  expect(csp).toContain("object-src 'none'")
  expect(csp).toContain("form-action 'none'")
  expect(csp).toContain("script-src 'self'")
  expect(csp).toContain("connect-src 'self' ws://192.168.1.50:8787 wss://192.168.1.50:8787")
  expect(csp).not.toMatch(/connect-src[^;]*\bws:(?!\/\/)/)
  expect(csp).not.toMatch(/connect-src[^;]*\bwss:(?!\/\/)/)
  expect(html.headers.get('permissions-policy')).toContain('camera=()')
  expect(html.headers.get('strict-transport-security')).toBeUndefined()
  expect(html.headers.get('x-content-type-options')).toBe('nosniff')

  const tlsHost = createHubWebHost(distDir, { tls: true })
  const tlsHtml = mockReqRes('/', 'GET', { host: 'relay.example.com', encrypted: true })
  tlsHost.handleRequest(tlsHtml.req, tlsHtml.res)
  expect(tlsHtml.getStatus()).toBe(200)
  expect(tlsHtml.headers.get('strict-transport-security')).toContain('max-age=31536000')
  expect(tlsHtml.headers.get('content-security-policy')).toContain(
    "connect-src 'self' wss://relay.example.com"
  )

  const themeScript = mockReqRes('/theme-init.js', 'GET', { host: '192.168.1.50:8787' })
  host.handleRequest(themeScript.req, themeScript.res)
  expect(themeScript.getStatus()).toBe(200)
  expect(themeScript.headers.get('content-type')).toBe('text/javascript; charset=utf-8')

  const badEncoding = mockReqRes('/%E0%A4%A', 'GET', { host: '192.168.1.50:8787' })
  host.handleRequest(badEncoding.req, badEncoding.res)
  expect(badEncoding.getStatus()).toBe(400)

  const integrity = mockReqRes('/integrity-manifest.json')
  host.handleRequest(integrity.req, integrity.res)
  expect(integrity.getStatus()).toBe(404)

  const manifest = mockReqRes('/manifest.webmanifest')
  host.handleRequest(manifest.req, manifest.res)
  expect(manifest.getStatus()).toBe(200)
  expect(manifest.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8')

  const icon = mockReqRes('/favicon.svg')
  host.handleRequest(icon.req, icon.res)
  expect(icon.getStatus()).toBe(200)
  expect(icon.headers.get('content-type')).toBe('image/svg+xml')

  const symlinkEscape = mockReqRes('/assets/leak.js')
  host.handleRequest(symlinkEscape.req, symlinkEscape.res)
  expect(symlinkEscape.getStatus()).toBe(404)

  const localImage = mockReqRes('/api/local-image?path=/etc/passwd')
  host.handleRequest(localImage.req, localImage.res)
  expect(localImage.getStatus()).toBe(404)
})
