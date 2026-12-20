import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, normalize, resolve, sep } from 'node:path'
import {
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  HUB_CAPABILITIES,
  MAX_HUB_FRAME_BYTES,
  workbenchAssetType
} from '@harbor/contracts'

export interface HubWebHostOptions {
  readonly buildId?: string
  readonly protocolVersion?: number
  readonly maxFrameBytes?: number
  readonly capabilities?: readonly string[]
}

export interface HubWebHost {
  handleRequest(req: IncomingMessage, res: ServerResponse): void
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "manifest-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self' ws: wss:",
      "script-src 'self'"
    ].join('; ')
  )
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function normalizeIndexHtml(rawHtml: string, buildId?: string): string {
  let html = rawHtml.includes('name="harbor-access"')
    ? rawHtml
    : rawHtml.replace('<head>', '<head><meta name="harbor-access" content="hub">')
  if (buildId && !html.includes('name="harbor-build-id"')) {
    html = html.replace(
      '<head>',
      `<head><meta name="harbor-build-id" content="${escapeHtmlAttr(buildId)}">`
    )
  }
  return html
    .replaceAll('src="./assets/', 'src="/assets/')
    .replaceAll('href="./assets/', 'href="/assets/')
    .replaceAll('href="./favicon.svg"', 'href="/favicon.svg"')
    .replaceAll('href="./manifest.webmanifest"', 'href="/manifest.webmanifest"')
}

export function createHubWebHost(
  staticDir?: string | null,
  options: HubWebHostOptions = {}
): HubWebHost {
  const root = staticDir ? resolve(staticDir) : null
  const healthPayload = JSON.stringify({
    ok: true,
    compatTag: COMPAT_PROTOCOL_TAG,
    protocolVersion: options.protocolVersion ?? COMPAT_PROTOCOL_VERSION,
    maxFrameBytes: options.maxFrameBytes ?? MAX_HUB_FRAME_BYTES,
    capabilities: options.capabilities ?? [...HUB_CAPABILITIES],
    ...(options.buildId ? { buildId: options.buildId } : {})
  })

  return {
    handleRequest(req: IncomingMessage, res: ServerResponse): void {
      applySecurityHeaders(res)

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end()
        return
      }

      const rawUrl = req.url ?? '/'
      const pathname = decodeURIComponent(rawUrl.split('?')[0] ?? '/')

      if (pathname === '/healthz') {
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.writeHead(200).end(req.method === 'HEAD' ? undefined : healthPayload)
        return
      }

      if (!root) {
        res.writeHead(404).end()
        return
      }

      if (pathname.startsWith('/api/')) {
        // Hub never exposes daemon HTTP APIs or plaintext local-image endpoints.
        res.writeHead(404).end()
        return
      }

      if (pathname === '/' || pathname === '/index.html') {
        const indexPath = join(root, 'index.html')
        if (!existsSync(indexPath)) {
          res.writeHead(404).end()
          return
        }
        const html = normalizeIndexHtml(readFileSync(indexPath, 'utf8'), options.buildId)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.writeHead(200).end(req.method === 'HEAD' ? undefined : html)
        return
      }

      const relPath = normalize(pathname.replace(/^\/+/, ''))
      const candidate = resolve(root, relPath)
      if (!candidate.startsWith(root + sep)) {
        res.writeHead(403).end()
        return
      }

      const contentType =
        pathname === '/favicon.svg'
          ? 'image/svg+xml'
          : pathname === '/manifest.webmanifest'
            ? 'application/manifest+json; charset=utf-8'
            : pathname.startsWith('/assets/')
              ? workbenchAssetType(pathname.slice('/assets/'.length))
              : undefined

      if (contentType && existsSync(candidate)) {
        try {
          const st = lstatSync(candidate)
          const realRoot = realpathSync(root)
          const realCandidate = realpathSync(candidate)
          if (!st.isSymbolicLink() && st.isFile() && realCandidate.startsWith(realRoot + sep)) {
            res.setHeader(
              'Cache-Control',
              pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
            )
            res.setHeader('Content-Type', contentType)
            const bytes = readFileSync(realCandidate)
            res.writeHead(200).end(req.method === 'HEAD' ? undefined : bytes)
            return
          }
        } catch {
          // Fall through to 404
        }
      }

      res.writeHead(404).end()
    }
  }
}
