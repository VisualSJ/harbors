import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { RPC_METHOD, WorkbenchReleaseRequest, type PluginBundle, type PluginStatus } from '@harbor/contracts'
import type { HarborRpcClient } from '../../rpc-client/index.js'

const PLUGIN_COOKIE_NAME = 'harbor_plugin_session'

function safeEqual(a: string | undefined, b: string): boolean {
  if (!a || !b) return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function pluginCookieToken(session: string): string {
  return createHmac('sha256', session).update('harbor-plugin-asset-cookie').digest('hex')
}

function readCookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=')
    if (eqIdx === -1) continue
    const key = part.slice(0, eqIdx).trim()
    if (key === name) return part.slice(eqIdx + 1).trim()
  }
  return undefined
}

function isAuthorizedForScript(req: IncomingMessage, session: string): boolean {
  const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
  if (safeEqual(auth, 'Bearer ' + session)) return true
  const cookieHeader = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined
  const cookieVal = readCookieValue(cookieHeader, PLUGIN_COOKIE_NAME)
  return safeEqual(cookieVal, pluginCookieToken(session))
}

// Only the authenticated local workbench may negotiate or load a release.
// Script tags use a session-bound HttpOnly SameSite=Strict cookie issued on
// authenticated status negotiation; API calls may also present Bearer auth.
export async function servePlugins(
  req: IncomingMessage,
  res: ServerResponse,
  session: string,
  client: HarborRpcClient
) {
  const url = req.url!
  const script = /^\/api\/plugins\/([a-z]+)\/([a-f0-9-]{36})\.js$/.exec(url)
  if (script && req.method === 'GET') {
    if (!isAuthorizedForScript(req, session)) {
      return res.writeHead(401).end()
    }
    const reply = await client.call<PluginBundle['frontend']>(RPC_METHOD.DAEMON_PLUGINS, {
      action: 'assets',
      id: script[1],
      revision: script[2]
    })
    if (!reply.ok || !reply.value) return res.writeHead(404).end()
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    return res.end(reply.value.js)
  }
  if (!safeEqual(req.headers.authorization, 'Bearer ' + session)) return res.writeHead(403).end()
  // Business changes require bearer authentication and both optimistic locks.
  const selection = /^\/api\/plugins\/business\/(task|bot)\/(builtin|[a-f0-9-]{36})\/([a-f0-9-]{36})\/(enable|disable)$/.exec(url)
  if (selection && req.method === 'POST') {
    const parsed = WorkbenchReleaseRequest.safeParse({
      action: 'setEnabled', businessVersion: 1, id: selection[1], revision: selection[2],
      generation: selection[3], enabled: selection[4] === 'enable'
    })
    if (!parsed.success) return res.writeHead(400).end()
    const result = await client.call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, parsed.data)
    if (!result.ok) return res.writeHead(409).end()
    res.setHeader('Content-Type', 'application/json')
    return res.end(JSON.stringify(result.value))
  }
  const action = /^\/api\/plugins\/(restart|rollback|css)\/([a-z]+)\/([a-f0-9-]{36})$/.exec(url)
  res.setHeader('Content-Type', 'application/json')
  if (action?.[1] === 'css' && req.method === 'GET') {
    const reply = await client.call<PluginBundle['frontend']>(RPC_METHOD.DAEMON_PLUGINS, {
      action: 'assets',
      id: action[2],
      revision: action[3]
    })
    return reply.ok && reply.value ? res.end(JSON.stringify(reply.value.css)) : res.writeHead(404).end()
  }
  const params =
    url === '/api/plugins' && req.method === 'GET'
      ? { action: 'status', businessVersion: 1 }
      : req.method === 'POST' && action && action[1] !== 'css'
        ? { action: action[1], id: action[2], revision: action[3] }
        : null
  if (!params) return res.writeHead(404).end()
  const result = await client.call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, params)
  if (!result.ok) return res.writeHead(409).end()
  if (url === '/api/plugins' && req.method === 'GET') {
    res.setHeader(
      'Set-Cookie',
      `${PLUGIN_COOKIE_NAME}=${pluginCookieToken(session)}; HttpOnly; SameSite=Strict; Path=/api/plugins`
    )
  }
  return res.end(JSON.stringify(result.value))
}
