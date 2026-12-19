import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createHubWebHost } from '../../../../hub/index.js'

function mockReqRes(url: string, method = 'GET') {
  const headers = new Map<string, string>()
  let status = 200
  let body: Buffer | string = ''
  const req = { url, method } as unknown as IncomingMessage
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

it('serves static PWA assets & /integrity-manifest.json with strict CSP while blocking symlinks and /api/ routes', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hb-hub-web-'))
  onTestFinished(() => rmSync(rootDir, { recursive: true, force: true }))

  const distDir = join(rootDir, 'dist')
  mkdirSync(join(distDir, 'assets'), { recursive: true })
  writeFileSync(join(rootDir, 'outside.js'), 'secret()')
  writeFileSync(
    join(distDir, 'index.html'),
    '<!doctype html><html><head><link rel="manifest" href="./manifest.webmanifest"></head><body><script type="module" src="./assets/app.js"></script></body></html>'
  )
  writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log("ok")')
  symlinkSync(join(rootDir, 'outside.js'), join(distDir, 'assets', 'leak.js'))
  writeFileSync(
    join(distDir, 'manifest.webmanifest'),
    JSON.stringify({ name: 'Harbors', short_name: 'Harbors', start_url: '/', display: 'standalone' })
  )
  writeFileSync(join(distDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')

  const host = createHubWebHost(distDir)

  const html = mockReqRes('/')
  host.handleRequest(html.req, html.res)
  expect(html.getStatus()).toBe(200)
  expect(String(html.getBody())).toContain('meta name="harbor-access" content="hub"')
  expect(html.headers.get('content-security-policy')).toContain("manifest-src 'self'")
  expect(html.headers.get('x-content-type-options')).toBe('nosniff')

  const integrity = mockReqRes('/integrity-manifest.json')
  host.handleRequest(integrity.req, integrity.res)
  expect(integrity.getStatus()).toBe(200)
  const parsedIntegrity = JSON.parse(String(integrity.getBody()))
  expect(parsedIntegrity).toMatchObject({
    version: 1,
    rootHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    files: {
      'index.html': expect.stringMatching(/^[a-f0-9]{64}$/),
      'assets/app.js': expect.stringMatching(/^[a-f0-9]{64}$/)
    }
  })
  expect(parsedIntegrity.files).not.toHaveProperty('assets/leak.js')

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
