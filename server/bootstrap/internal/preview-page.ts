import { createHash } from 'node:crypto'
import type { RequestParams, RequestResults } from '@harbor/contracts'

type Query = RequestParams<'resource.read'>
export interface PreviewPageOptions {
  readonly getBlockedPorts?: () => Iterable<number | string>
}

const allowed = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]'])
const chunk = 192 * 1024
const pages = new Map<string, { key: string; bytes: Buffer; mime: string; until: number }>()
function fail(message: string): never {
  throw Object.assign(Error(message), { name: 'ResourceError' })
}

function collectBlockedPorts(options?: PreviewPageOptions): Set<number> {
  const blocked = new Set<number>([4310, 4311])
  const addPort = (raw: number | string | undefined): void => {
    if (raw === undefined || raw === null) return
    const str = String(raw).trim()
    if (!/^\d+$/.test(str)) return
    const num = Number.parseInt(str, 10)
    if (Number.isInteger(num) && num > 0 && num <= 65535) {
      blocked.add(num)
    }
  }
  addPort(process.env.HARBOR_WEB_PORT)
  addPort(process.env.HARBOR_WS_PORT)
  if (options?.getBlockedPorts) {
    for (const port of options.getBlockedPorts()) {
      addPort(port)
    }
  }
  return blocked
}

// Only fetch the referenced development page and its same-origin static dependencies.
// No listener, forwarded credentials, redirects, arbitrary subrequests or proxy API.
async function build(url: URL, options?: PreviewPageOptions) {
  const blockedPorts = collectBlockedPorts(options)
  const portNum = Number(url.port)
  if (
    url.protocol !== 'http:' ||
    !allowed.has(url.hostname) ||
    url.username ||
    url.password ||
    !Number.isInteger(portNum) ||
    portNum < 1024 ||
    portNum > 65535 ||
    blockedPorts.has(portNum)
  )
    fail('仅支持本机 HTTP 开发预览地址')
  const signal = AbortSignal.timeout(11000)
  let budget = 10 * 1024 * 1024
  async function get(target: URL) {
    const targetPort = Number(target.port)
    if (
      url.origin !== target.origin ||
      target.username ||
      target.password ||
      !Number.isInteger(targetPort) ||
      blockedPorts.has(targetPort)
    )
      throw Error()
    const fixed = new URL(target)
    if (fixed.hostname !== '[::1]') fixed.hostname = '127.0.0.1'
    const res = await fetch(fixed, { signal, redirect: 'manual', credentials: 'omit' })
    if (res.status >= 300 && res.status < 400) {
      fail('预览地址禁止重定向')
    }
    if (!res.ok || !res.body) throw Error()
    const bytes: Buffer[] = []
    for await (const piece of res.body) {
      budget -= piece.byteLength
      if (budget < 0) fail('预览资源过大')
      bytes.push(Buffer.from(piece))
    }
    return {
      mime: res.headers.get('content-type')?.split(';')[0]?.toLowerCase(),
      bytes: Buffer.concat(bytes)
    }
  }
  const entry = await get(url)
  if (entry.mime && /^image\/(?:png|jpe?g|webp|gif|avif)$/.test(entry.mime))
    return { bytes: entry.bytes, mime: entry.mime }
  if (entry.mime !== 'text/html') fail('该地址没有返回预览页面')
  const replacements = new Map<string, string>()
  const imports = new Map<string, string>()
  const bundled: Record<string, string> = {}
  // Data URL modules cannot resolve relative imports. A local import map also handles cycles.
  async function moduleImports(code: string, base: URL) {
    const specifiers = /\b(?:from\s*|import\s*(?:\(\s*)?)(["'])([./][^"'\n]+)\1/g
    let rewritten = '',
      cursor = 0
    for (const m of code.matchAll(specifiers)) {
      const target = new URL(m[2]!, base)
      if (target.origin !== url.origin || imports.size >= 96) continue
      let alias = imports.get(target.href)
      if (!alias) {
        alias = 'preview-module-' + imports.size
        imports.set(target.href, alias)
        bundled[alias] = await asset(target.href, base)
      }
      rewritten += code.slice(cursor, m.index) + m[0].replace(m[2]!, alias)
      cursor = m.index + m[0].length
    }
    return rewritten + code.slice(cursor)
  }
  async function asset(raw: string, base: URL) {
    if (raw.startsWith('data:') || raw.startsWith('#')) return raw
    const target = new URL(raw, base)
    if (replacements.has(target.href)) return replacements.get(target.href)!
    if (
      replacements.size >= 96 ||
      !/\.(?:css|m?js|tsx?|jsx|png|jpg|jpeg|webp|gif|avif|svg|ico|woff2?|ttf)$/i.test(target.pathname)
    )
      return 'about:blank'
    replacements.set(target.href, 'about:blank')
    try {
      const { mime, bytes } = await get(target)
      if (
        !mime ||
        !/^(?:image\/[\w.+-]+|font\/[\w.-]+|text\/css|(?:application|text)\/javascript)$/.test(mime)
      )
        return 'about:blank'
      let content = bytes
      if (mime.endsWith('/javascript')) content = Buffer.from(await moduleImports(bytes.toString(), target))
      if (mime === 'text/css') {
        let css = bytes.toString()
        for (const match of [...css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)].slice(0, 64)) {
          css = css.replace(match[0], 'url("' + (await asset(match[1]!, target)) + '")')
          if (css.length > 3 * 1024 * 1024) throw Error()
        }
        content = Buffer.from(css)
      }
      const data = 'data:' + mime + ';base64,' + content.toString('base64')
      replacements.set(target.href, data)
      return data
    } catch {
      return 'about:blank'
    }
  }
  let html = entry.bytes.toString()
  const pattern = /<(?:script|link|img|source)\b[^>]*?\s(?:src|href)\s*=\s*["']([^"']+)["'][^>]*>/gi
  for (const match of [...html.matchAll(pattern)].slice(0, 96)) {
    const raw = match[1]!
    const resolved = await asset(raw, url)
    html = html.replace(match[0], () => match[0].replace(raw, () => resolved))
    if (html.length > 16 * 1024 * 1024) fail('预览资源过大')
  }
  if (imports.size)
    html = '<script type="importmap">' + JSON.stringify({ imports: bundled }) + '</script>' + html
  if (html.length > 16 * 1024 * 1024) fail('预览资源过大')
  return { bytes: Buffer.from(html), mime: entry.mime }
}

export async function previewPage(
  q: Query,
  options?: PreviewPageOptions
): Promise<RequestResults['resource.read']> {
  const key = JSON.stringify([q.sessionId, q.turnId, q.path, q.parent])
  const now = Date.now()
  for (const [id, page] of pages) if (page.until < now) pages.delete(id)
  let rev = q.revision
  if (!q.offset) {
    let page
    try {
      page = await build(new URL(q.path), options)
    } catch (e) {
      if ((e as Error).name === 'ResourceError') throw e
      fail('预览服务不可用，请确认原设备上的服务仍在运行')
    }
    rev = createHash('sha256').update(key).update(page.bytes).digest('hex')
    if (pages.size >= 4) pages.delete(pages.keys().next().value!)
    pages.set(rev, { ...page, key, until: Date.now() + 120000 })
  }
  const saved = rev && pages.get(rev)
  if (!rev || !saved || saved.key !== key || q.offset >= saved.bytes.length) fail('页面已过期，请重新打开')
  const data = saved.bytes.subarray(q.offset, q.offset + chunk).toString('base64')
  return { data, mime: saved.mime, size: saved.bytes.length, name: 'preview.html', revision: rev }
}
