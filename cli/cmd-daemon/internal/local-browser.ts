import { execFile } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { promisify } from 'node:util'

const random = () => randomBytes(32).toString('hex')

export async function confirmBrowser(code: string): Promise<boolean> {
  const message = '仅当 Harbors 页面显示相同核对码时才允许。此浏览器将能读写文件、执行命令，今后自动连接。'
  const options = { timeout: 65000 }
  try {
    if (process.platform === 'darwin') {
      const script = 'set answer to display dialog "允许此浏览器访问本机 Harbors？\\n\\n核对码  ' + code +
        '\\n\\n' + message + '" with title "Harbors" buttons {"拒绝", "允许"} default button 1 cancel button 1 giving up after 60' +
        '\nreturn (button returned of answer is "允许") and not (gave up of answer)'
      const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-e', script], options)
      return stdout.trim() === 'true'
    }
    if (process.platform === 'linux') {
      await promisify(execFile)('zenity', ['--question', '--default-cancel', '--timeout=60',
        '--title=Harbors', '--text=允许此浏览器访问本机 Harbors？\n\n核对码  ' + code + '\n\n' + message], options)
      return true
    }
    throw new Error('No supported confirmation dialog')
  } catch (error) {
    // osascript returns 1 on Cancel. zenity uses 1 for Cancel and 5 for timeout.
    const exit = (error as { code?: number }).code
    if (exit === 1 || exit === 5) return false
    throw error
  }
}

// A remembered browser proves possession of its own key. The daemon credential
// stays in the CLI and a new challenge invalidates proofs from earlier launches.
export function localBrowserAccess(origin: string, token: string, session: string, confirm: typeof confirmBrowser) {
  const challenge = random()
  const activeBrowsers = new Set<string>()
  const revokedBrowsers = new Set<string>()
  const key = (id: string) => createHmac('sha256', token).update('browser:' + origin + ':' + id).digest()
  function issue() {
    const id = random()
    activeBrowsers.add(id)
    return id + '.' + key(id).toString('hex')
  }
  function revoke(id: string): boolean {
    if (!/^[a-f0-9]{64}$/.test(id)) return false
    revokedBrowsers.add(id)
    return activeBrowsers.delete(id)
  }
  function list(): readonly string[] {
    return [...activeBrowsers]
  }

  let prompting = false
  async function serve(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    if (req.method === 'GET') return res.end(challenge)
    if (req.method === 'DELETE') {
      if (req.headers.origin && req.headers.origin !== origin) return res.writeHead(403).end()
      const url = new URL(req.url ?? '/api/local-browser', origin)
      const targetId = url.searchParams.get('id') ?? ''
      if (!targetId) return res.writeHead(400).end()
      const ok = revoke(targetId)
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      return res.writeHead(ok ? 200 : 404).end(JSON.stringify({ revoked: ok, id: targetId }))
    }
    if (req.method !== 'POST' || req.headers.origin !== origin) return res.writeHead(403).end()
    const proof = req.headers['x-harbor-proof']
    if (typeof proof === 'string') {
      const match = /^([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(proof)
      if (!match) return res.writeHead(401).end()
      const browserId = match[1]!
      if (revokedBrowsers.has(browserId)) return res.writeHead(401).end()
      const expected = createHmac('sha256', key(browserId)).update(challenge).digest()
      if (!timingSafeEqual(expected, Buffer.from(match[2]!, 'hex'))) return res.writeHead(401).end()
      activeBrowsers.add(browserId)
      return res.end(JSON.stringify({ session }))
    }
    const code = req.headers['x-harbor-confirm']
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return res.writeHead(400).end()
    if (prompting) return res.writeHead(409).end()
    prompting = true
    try {
      if (!await confirm(code)) return res.writeHead(403).end()
      if (!res.destroyed) res.end(JSON.stringify({ session, browser: issue() }))
    } finally {
      prompting = false
    }
  }
  return { issue, revoke, list, serve }
}
