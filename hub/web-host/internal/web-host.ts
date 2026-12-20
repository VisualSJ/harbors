import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, normalize, resolve, sep } from 'node:path'
import { workbenchAssetType } from '@harbor/contracts'

export interface HubWebHostOptions {
  readonly tls?: boolean
  readonly trustProxy?: boolean
}

export interface HubWebHost {
  handleRequest(req: IncomingMessage, res: ServerResponse): void
}

const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'

function sanitizeRequestHost(rawHost: string | undefined): string | null {
  if (!rawHost) return null
  const trimmed = rawHost.trim()
  if (!trimmed || /[\s/;,'"`\\]/.test(trimmed)) return null
  try {
    const parsed = new URL(`http://${trimmed}`)
    if (
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password ||
      !parsed.hostname
    ) {
      return null
    }
    const lower = trimmed.toLowerCase()
    const matches =
      lower === parsed.host || (parsed.port === '' && lower === `${parsed.hostname}:80`)
    return matches ? parsed.host : null
  } catch {
    return null
  }
}

function isTlsRequest(req: IncomingMessage, options?: HubWebHostOptions): boolean {
  if (options?.tls) return true
  const socket = req.socket as { encrypted?: boolean } | undefined
  if (socket?.encrypted === true) return true
  if (options?.trustProxy) {
    const forwardedProto = req.headers?.['x-forwarded-proto']
    if (typeof forwardedProto === 'string') {
      const first = forwardedProto.split(',')[0]?.trim().toLowerCase()
      if (first === 'https') return true
    }
  }
  return false
}

function buildConnectSrc(req: IncomingMessage, isTls: boolean): string {
  const host = sanitizeRequestHost(req.headers?.host)
  if (!host) {
    return "connect-src 'self'"
  }
  if (isTls) {
    return `connect-src 'self' wss://${host}`
  }
  return `connect-src 'self' ws://${host} wss://${host}`
}

function applySecurityHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  options?: HubWebHostOptions
): void {
  const isTls = isTlsRequest(req, options)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Permissions-Policy', PERMISSIONS_POLICY)
  if (isTls) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  }
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "object-src 'none'",
      "form-action 'none'",
      "manifest-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      buildConnectSrc(req, isTls),
      "script-src 'self'"
    ].join('; ')
  )
}

function normalizeIndexHtml(rawHtml: string): string {
  const withMeta = rawHtml.includes('name="harbor-access"')
    ? rawHtml
    : rawHtml.replace('<head>', '<head><meta name="harbor-access" content="hub">')
  return withMeta
    .replaceAll('src="./assets/', 'src="/assets/')
    .replaceAll('href="./assets/', 'href="/assets/')
    .replaceAll('src="./theme-init.js"', 'src="/theme-init.js"')
    .replaceAll('href="./favicon.svg"', 'href="/favicon.svg"')
    .replaceAll('href="./manifest.webmanifest"', 'href="/manifest.webmanifest"')
}

export function createHubWebHost(
  staticDir?: string | null,
  options?: HubWebHostOptions
): HubWebHost {
  const root = staticDir ? resolve(staticDir) : null

  return {
    handleRequest(req: IncomingMessage, res: ServerResponse): void {
      applySecurityHeaders(req, res, options)

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end()
        return
      }

      const rawUrl = req.url ?? '/'
      let pathname: string
      try {
        pathname = decodeURIComponent(rawUrl.split('?')[0] ?? '/')
      } catch {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.writeHead(400).end(req.method === 'HEAD' ? undefined : 'Bad Request')
        return
      }

      if (pathname === '/healthz') {
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.writeHead(200).end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true }))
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
        const html = normalizeIndexHtml(readFileSync(indexPath, 'utf8'))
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
            : pathname === '/theme-init.js'
              ? 'text/javascript; charset=utf-8'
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
