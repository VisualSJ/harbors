import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { loadLanApp } from '../../../../server/transport-ws/internal/lan-files.js'

function mockResponse() {
  const headers = new Map<string, string>()
  let status = 200
  let body: Buffer | string = ''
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
  return { res, headers, getStatus: () => status, getBody: () => body }
}

it('serves manifest.webmanifest and favicon.svg with strict MIME types and manifest-src CSP in LAN static hosting', async () => {
  const distDir = mkdtempSync(join(tmpdir(), 'hb-lan-pwa-'))
  onTestFinished(() => rmSync(distDir, { recursive: true, force: true }))

  mkdirSync(join(distDir, 'assets'), { recursive: true })
  writeFileSync(
    join(distDir, 'index.html'),
    '<!doctype html><html><head><link rel="manifest" href="./manifest.webmanifest"></head><body><script type="module" src="./assets/app.js"></script></body></html>'
  )
  writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log("ok")')
  writeFileSync(
    join(distDir, 'manifest.webmanifest'),
    JSON.stringify({ name: 'Harbors', short_name: 'Harbors', start_url: '/', display: 'standalone' })
  )
  writeFileSync(join(distDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')

  const serve = await loadLanApp(distDir)

  const htmlRes = mockResponse()
  await serve(htmlRes.res, '/', 'https://192.168.1.2:4310')
  expect(htmlRes.getStatus()).toBe(200)
  expect(htmlRes.headers.get('content-security-policy')).toContain("manifest-src 'self'")

  const manifestRes = mockResponse()
  await serve(manifestRes.res, '/manifest.webmanifest', 'https://192.168.1.2:4310')
  expect(manifestRes.getStatus()).toBe(200)
  expect(manifestRes.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8')
  expect(JSON.parse(String(manifestRes.getBody()))).toMatchObject({
    name: 'Harbors',
    display: 'standalone'
  })

  const iconRes = mockResponse()
  await serve(iconRes.res, '/favicon.svg', 'https://192.168.1.2:4310')
  expect(iconRes.getStatus()).toBe(200)
  expect(iconRes.headers.get('content-type')).toBe('image/svg+xml')

  const unknownRes = mockResponse()
  await serve(unknownRes.res, '/secret.txt', 'https://192.168.1.2:4310')
  expect(unknownRes.getStatus()).toBe(404)
})
