import { workbenchAssetType } from '@harbor/contracts'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import path from 'node:path'
import { IMAGE_MIME_BY_EXT, MAX_LOCAL_IMAGE_BYTES } from './ws-transport.js'

async function readFileUnder(root: string, file: string, maxBytes: number) {
  const canonical = await realpath(file)
  const relative = path.relative(root, canonical)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid resource')
  const fd = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await fd.stat()
    if (!info.isFile() || info.size > maxBytes || info.nlink !== 1) throw new Error('Invalid file')
    // Recheck the opened object after resolving the parent chain, including directory symlinks.
    const current = await stat(canonical)
    if (current.dev !== info.dev || current.ino !== info.ino || await realpath(canonical) !== canonical) {
      throw new Error('Resource changed')
    }
    const data = Buffer.alloc(info.size)
    const { bytesRead } = await fd.read(data, 0, data.length, 0)
    if (bytesRead !== info.size) throw new Error('Resource truncated')
    return data
  } finally {
    await fd.close()
  }
}

// Only replace the current bounded snapshot after validating a complete build.
// No path supplied by an HTTP request is resolved against the file system.
export async function loadLanApp(distDir: string) {
  const index = path.join(distDir, 'index.html')
  let version = (await stat(index)).mtimeMs
  let serve = await snapshot(distDir)
  let loading: Promise<void> | undefined
  async function refresh() {
    const next = (await stat(index)).mtimeMs
    if (next === version) return
    serve = await snapshot(distDir)
    version = next
  }
  return async (res: ServerResponse, url: string, origin: string) => {
    if (url === '/' || url === '/index.html') {
      loading ??= refresh().catch(() => {}).finally(() => { loading = undefined })
      await loading
    }
    serve(res, url, origin)
  }
}

async function snapshot(distDir: string) {
  if (!(await lstat(distDir)).isDirectory()) throw new Error('Not a production build')
  const root = await realpath(distDir)
  const index = path.join(root, 'index.html')
  const assets = path.join(root, 'assets')
  if (!(await lstat(index)).isFile() || !(await lstat(assets)).isDirectory()) {
    throw new Error('Production build missing')
  }
  const html = (await readFileUnder(root, index, 1024 * 1024)).toString('utf8')
    .replace('<head>', '<head><meta name="harbor-access" content="lan">')
  if (!html.includes('name="harbor-access"') || html.includes('/@vite/client') || html.includes('/main.tsx')) {
    throw new Error('Invalid production index')
  }
  const files = new Map<string, { type: string; data: Buffer }>()
  let available = 64 * 1024 * 1024
  for (const entry of await readdir(assets, { withFileTypes: true })) {
    const type = workbenchAssetType(entry.name)
    if (!entry.isFile() || !type) continue
    const data = await readFileUnder(assets, path.join(assets, entry.name), available)
    files.set('/assets/' + entry.name, { type, data })
    available -= data.length
  }
  for (const [name, type] of [
    ['favicon.svg', 'image/svg+xml'],
    ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']
  ] as const) {
    try {
      const filePath = path.join(root, name)
      if ((await lstat(filePath)).isFile()) {
        const data = await readFileUnder(root, filePath, Math.min(available, 1024 * 1024))
        files.set('/' + name, { type, data })
        available -= data.length
      }
    } catch {
      // Optional static metadata file may be absent in minimal test fixtures.
    }
  }
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)]
  if (
    !scripts.length ||
    scripts.some((m) => {
      const src = m[1]!
      const key = src.startsWith('./') ? src.slice(1) : src
      return !files.has(key)
    })
  ) {
    throw new Error('Missing production script')
  }

  return (res: ServerResponse, url: string, origin: string) => {
    if (url === '/' || url === '/index.html') {
      const nonce = randomBytes(16).toString('base64')
      const csp = [
        "default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'",
        "manifest-src 'self'",
        "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", "img-src 'self' data: blob:",
        "script-src 'self' 'nonce-" + nonce + "'", "connect-src 'self' " + origin.replace('https:', 'wss:')
      ]
      res.setHeader('Content-Security-Policy', csp.join('; '))
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(html.replaceAll('<script>', '<script nonce="' + nonce + '">'))
      return
    }
    const file = files.get(url)
    if (!file) return void res.writeHead(404).end()
    res.setHeader('Content-Type', file.type)
    res.end(file.data)
  }
}

export async function sendWorkspaceImage(
  res: ServerResponse, url: URL, roots: readonly string[], authorized: () => boolean
) {
  const file = url.searchParams.get('path') ?? ''
  const type = IMAGE_MIME_BY_EXT[path.extname(file).toLowerCase()]
  if (type && path.isAbsolute(file) && url.searchParams.size === 1) {
    for (const root of roots) {
      if (!path.isAbsolute(root)) continue
      const relative = path.relative(root, file)
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue
      try {
        if (!(await lstat(root)).isDirectory()) continue
        const canonical = await realpath(root)
        if (canonical === path.parse(canonical).root) continue
        const data = await readFileUnder(canonical, file, MAX_LOCAL_IMAGE_BYTES)
        if (!authorized()) return void res.writeHead(401).end()
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
        res.setHeader('Content-Type', type)
        res.end(data)
        return
      } catch {
        // Do not distinguish missing files from denied files.
      }
    }
  }
  res.writeHead(404).end()
}
