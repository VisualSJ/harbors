import { timingSafeEqual } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'

const O_NOFOLLOW =
  process.platform !== 'win32' && typeof constants.O_NOFOLLOW === 'number'
    ? constants.O_NOFOLLOW
    : 0

const ASSET_CONTENT_TYPES = Object.freeze({
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm'
})

function parseIPv4(host) {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets = []
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null
    const value = Number(part)
    if (value < 0 || value > 255) return null
    octets.push(value)
  }
  return octets
}

function isLoopbackHost(hostname) {
  const lower = hostname.toLowerCase()
  if (lower === 'localhost' || lower === '[::1]' || lower === '::1') return true
  const ipv4 = parseIPv4(lower)
  return ipv4 !== null && ipv4[0] === 127
}

export function normalizeAllowedRelayOrigin(raw, options = {}) {
  if (typeof raw !== 'string') {
    throw new Error('Relay entry must be a string URL')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('Relay URL must not be empty')
  }
  if (trimmed.includes('*')) {
    throw new Error(`Wildcard Relay entry is forbidden: ${trimmed}`)
  }
  if (/^(?:wss?|https?):?$/i.test(trimmed)) {
    throw new Error(`Bare scheme Relay entry is forbidden: ${trimmed}`)
  }
  if (/[\s;,'"`\\]/.test(trimmed)) {
    throw new Error(`Relay entry contains forbidden CSP characters: ${trimmed}`)
  }

  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid Relay URL: ${trimmed}`)
  }

  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new Error(`Relay URL must use wss:// (got ${parsed.protocol}): ${trimmed}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Relay URL must not contain credentials: ${trimmed}`)
  }
  if (!parsed.hostname) {
    throw new Error(`Relay URL must include a host: ${trimmed}`)
  }

  const loopback = isLoopbackHost(parsed.hostname)
  if (parsed.protocol === 'ws:' && !(options.allowLoopbackWs === true && loopback)) {
    throw new Error(
      `Plaintext ws:// Relay is forbidden in CSP (use wss://): ${trimmed}`
    )
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '')
  const defaultPort = parsed.protocol === 'wss:' ? '443' : '80'
  const portPart = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : ''
  return `${parsed.protocol}//${hostname}${portPart}`
}

export function normalizeAllowedRelays(allowedRelays = [], options = {}) {
  if (!Array.isArray(allowedRelays)) {
    throw new Error('allowedRelays must be an array of wss:// URLs')
  }
  const unique = new Set()
  for (const entry of allowedRelays) {
    unique.add(normalizeAllowedRelayOrigin(entry, options))
  }
  return [...unique].sort((a, b) => a.localeCompare(b))
}

export function buildStandaloneCspHeader(allowedRelays = [], options = {}) {
  const origins = normalizeAllowedRelays(allowedRelays, options)
  const connectSrc = origins.length > 0 ? `'self' ${origins.join(' ')}` : "'self'"
  return [
    "default-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "manifest-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${connectSrc}`,
    "script-src 'self'"
  ].join('; ')
}

function injectStandaloneMeta(rawHtml, allowLoopbackWs) {
  let html = rawHtml
  const tags = []
  if (!html.includes('name="harbor-access"')) {
    tags.push('<meta name="harbor-access" content="hub">')
  }
  if (!html.includes('name="harbor-mode"')) {
    tags.push('<meta name="harbor-mode" content="standalone-relay">')
  }
  if (allowLoopbackWs && !html.includes('name="harbor-allow-loopback-ws"')) {
    tags.push('<meta name="harbor-allow-loopback-ws" content="true">')
  }
  if (tags.length > 0) {
    html = html.replace('<head>', `<head>${tags.join('')}`)
  }
  return html
    .replaceAll('src="./assets/', 'src="/assets/')
    .replaceAll('href="./assets/', 'href="/assets/')
    .replaceAll('src="./theme-init.js"', 'src="/theme-init.js"')
    .replaceAll('href="./favicon.svg"', 'href="/favicon.svg"')
    .replaceAll('href="./manifest.webmanifest"', 'href="/manifest.webmanifest"')
}

function safeBearerMatch(authHeader, expectedToken) {
  if (!expectedToken || typeof authHeader !== 'string') return false
  const prefix = 'Bearer '
  if (!authHeader.startsWith(prefix)) return false
  const presented = Buffer.from(authHeader.slice(prefix.length).trim(), 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  if (presented.byteLength !== expected.byteLength || presented.byteLength === 0) return false
  return timingSafeEqual(presented, expected)
}

function readRelayConfigFile(configPath, options) {
  const st = lstatSync(configPath)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing non-regular or symlink relay config: ${configPath}`)
  }
  const fd = openSync(configPath, constants.O_RDONLY | O_NOFOLLOW)
  let raw
  try {
    raw = readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
  const parsed = JSON.parse(raw)
  const list = Array.isArray(parsed) ? parsed : parsed?.relays
  return normalizeAllowedRelays(list, options)
}

function writeRelayConfigFileAtomic(configPath, relays) {
  try {
    const existing = lstatSync(configPath)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to overwrite symlink or non-file config: ${configPath}`)
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  const tmp = `${configPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const payload = JSON.stringify({ version: 1, relays }, null, 2) + '\n'
  const fd = openSync(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
    0o600
  )
  let renamed = false
  try {
    writeSync(fd, payload, undefined, 'utf8')
    if (process.platform !== 'win32') {
      fchmodSync(fd, 0o600)
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(tmp, configPath)
    renamed = true
  } finally {
    if (!renamed) {
      try {
        unlinkSync(tmp)
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

function readJsonBody(req, maxBytes = 16 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.byteLength
      if (size > maxBytes) {
        rejectBody(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolveBody(null)
        return
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        rejectBody(new Error('Invalid JSON body'))
      }
    })
    req.on('error', rejectBody)
  })
}

function isTlsRequest(req, options) {
  if (options.tls) return true
  if (req.socket?.encrypted === true) return true
  if (options.trustProxy) {
    const proto = req.headers?.['x-forwarded-proto']
    if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https') {
      return true
    }
  }
  return false
}

export async function createStandaloneFrontendServer(options) {
  const staticRoot = resolve(options.staticDir)
  const allowLoopbackWs = Boolean(options.allowLoopbackWs)
  const relayConfigPath = options.relayConfigPath ? resolve(options.relayConfigPath) : null
  const adminToken = typeof options.adminToken === 'string' ? options.adminToken.trim() : ''
  const allowConfigWrite = Boolean(options.allowConfigWrite)

  const normOptions = { allowLoopbackWs }
  let activeRelays = normalizeAllowedRelays(
    options.allowedRelays ?? (relayConfigPath && existsSync(relayConfigPath) ? readRelayConfigFile(relayConfigPath, normOptions) : []),
    normOptions
  )
  let activeCspHeader = buildStandaloneCspHeader(activeRelays, normOptions)

  function reloadRelays(nextRelays) {
    let resolved
    if (nextRelays !== undefined) {
      resolved = normalizeAllowedRelays(nextRelays, normOptions)
      if (allowConfigWrite && relayConfigPath) {
        writeRelayConfigFileAtomic(relayConfigPath, resolved)
      }
    } else if (relayConfigPath && existsSync(relayConfigPath)) {
      resolved = readRelayConfigFile(relayConfigPath, normOptions)
    } else {
      resolved = [...activeRelays]
    }
    activeRelays = resolved
    activeCspHeader = buildStandaloneCspHeader(activeRelays, normOptions)
    return { allowedRelays: [...activeRelays], cspHeader: activeCspHeader }
  }

  function applyHeaders(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY)
    if (isTlsRequest(req, options)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
    }
    res.setHeader('Content-Security-Policy', activeCspHeader)
  }

  const handler = (req, res) => {
    applyHeaders(req, res)
    const rawUrl = req.url ?? '/'
    let pathname
    try {
      pathname = decodeURIComponent(rawUrl.split('?')[0] ?? '/')
    } catch {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.writeHead(400).end(req.method === 'HEAD' ? undefined : 'Bad Request')
      return
    }

    if (pathname === '/__harbor/csp/reload' && req.method === 'POST') {
      if (!adminToken) {
        res.writeHead(404).end()
        return
      }
      if (!safeBearerMatch(req.headers.authorization, adminToken)) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.writeHead(401).end(JSON.stringify({ ok: false, error: 'Unauthorized' }))
        return
      }
      void readJsonBody(req)
        .then((body) => {
          const next = body && typeof body === 'object' && Array.isArray(body.relays)
            ? body.relays
            : undefined
          const updated = reloadRelays(next)
          res.setHeader('Cache-Control', 'no-store')
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.writeHead(200).end(
            JSON.stringify({
              ok: true,
              allowedRelays: updated.allowedRelays,
              cspHeader: updated.cspHeader,
              reloadRequired: true
            })
          )
        })
        .catch((err) => {
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.writeHead(400).end(JSON.stringify({ ok: false, error: err?.message ?? 'Bad Request' }))
        })
      return
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end()
      return
    }

    if (pathname === '/healthz') {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.writeHead(200).end(
        req.method === 'HEAD'
          ? undefined
          : JSON.stringify({
              ok: true,
              mode: 'standalone-relay',
              allowedRelayCount: activeRelays.length
            })
      )
      return
    }

    if (pathname.startsWith('/api/')) {
      res.writeHead(404).end()
      return
    }

    if (pathname === '/' || pathname === '/index.html') {
      const indexPath = join(staticRoot, 'index.html')
      if (!existsSync(indexPath)) {
        res.writeHead(404).end()
        return
      }
      const html = injectStandaloneMeta(readFileSync(indexPath, 'utf8'), allowLoopbackWs)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.writeHead(200).end(req.method === 'HEAD' ? undefined : html)
      return
    }

    const relPath = normalize(pathname.replace(/^\/+/, ''))
    const candidate = resolve(staticRoot, relPath)
    if (!candidate.startsWith(staticRoot + sep)) {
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
              ? ASSET_CONTENT_TYPES[extname(pathname).toLowerCase()]
              : undefined

    if (contentType && existsSync(candidate)) {
      try {
        const st = lstatSync(candidate)
        const realRoot = realpathSync(staticRoot)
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

  const server = options.tls
    ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, handler)
    : createHttpServer(handler)

  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    server.close()
    throw new Error('Failed to resolve standalone frontend server address')
  }
  const displayHost =
    host === '0.0.0.0'
      ? '127.0.0.1'
      : host === '::'
        ? '[::1]'
        : host.includes(':') && !host.startsWith('[')
          ? `[${host}]`
          : host
  const scheme = options.tls ? 'https' : 'http'

  return {
    host,
    port: addr.port,
    httpUrl: `${scheme}://${displayHost}:${addr.port}`,
    getCurrentCsp: () => activeCspHeader,
    getAllowedRelays: () => [...activeRelays],
    reloadRelays,
    close: () =>
      new Promise((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections?.()
      })
  }
}

function isExecutedDirectly() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry)
  } catch {
    return false
  }
}

async function runCli(argv) {
  let staticDir = resolve(process.cwd(), 'frontend', 'dist')
  let host = '127.0.0.1'
  let port = 4320
  let relayConfigPath
  let allowedRelays = []
  let allowLoopbackWs = false
  let allowConfigWrite = false
  let trustProxy = false
  let adminToken = process.env.HARBOR_STANDALONE_ADMIN_TOKEN?.trim() || ''

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--allow-loopback-ws') {
      allowLoopbackWs = true
      continue
    }
    if (arg === '--allow-config-write') {
      allowConfigWrite = true
      continue
    }
    if (arg === '--trust-proxy') {
      trustProxy = true
      continue
    }
    const next = argv[i + 1]
    if (arg === '--static-dir' && next) {
      staticDir = resolve(next)
      i += 1
    } else if (arg === '--host' && next) {
      host = next
      i += 1
    } else if (arg === '--port' && next) {
      port = Number.parseInt(next, 10)
      i += 1
    } else if (arg === '--relays' && next) {
      allowedRelays = next.split(',').map((s) => s.trim()).filter(Boolean)
      i += 1
    } else if (arg === '--relay-config' && next) {
      relayConfigPath = resolve(next)
      i += 1
    } else if (arg === '--admin-token' && next) {
      adminToken = next.trim()
      i += 1
    }
  }

  const handle = await createStandaloneFrontendServer({
    staticDir,
    host,
    port,
    allowedRelays,
    relayConfigPath,
    allowLoopbackWs,
    allowConfigWrite,
    trustProxy,
    adminToken
  })
  process.stdout.write(
    `Harbors standalone frontend listening on ${handle.httpUrl}\nCSP: ${handle.getCurrentCsp()}\n`
  )
}

if (isExecutedDirectly()) {
  runCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`Failed to start standalone frontend server: ${err.message}\n`)
    process.exitCode = 1
  })
}
