import type { IncomingMessage, ServerResponse } from 'node:http'
import { RPC_METHOD, type PluginBundle, type PluginStatus } from '@harbor/contracts'
import type { HarborRpcClient } from '../../rpc-client/index.js'

// Only the authenticated local workbench may negotiate a release. Script URLs
// contain a random per-activation revision and are same-origin resources.
export async function servePlugins(req: IncomingMessage, res: ServerResponse, session: string, client: HarborRpcClient) {
  const url = req.url!
  const script = /^\/api\/plugins\/([a-z]+)\/([a-f0-9-]{36})\.js$/.exec(url)
  if (script && req.method === 'GET') {
    const reply = await client.call<PluginBundle['frontend']>(RPC_METHOD.DAEMON_PLUGINS,
      { action: 'assets', id: script[1], revision: script[2] })
    if (!reply.ok || !reply.value) return res.writeHead(404).end()
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
    return res.end(reply.value.js)
  }
  if (req.headers.authorization !== 'Bearer ' + session) return res.writeHead(403).end()
  const action = /^\/api\/plugins\/(restart|rollback|css)\/([a-z]+)\/([a-f0-9-]{36})$/.exec(url)
  res.setHeader('Content-Type', 'application/json')
  if (action?.[1] === 'css' && req.method === 'GET') {
    const reply = await client.call<PluginBundle['frontend']>(RPC_METHOD.DAEMON_PLUGINS,
      { action: 'assets', id: action[2], revision: action[3] })
    return reply.ok && reply.value ? res.end(JSON.stringify(reply.value.css)) : res.writeHead(404).end()
  }
  const params = url === '/api/plugins' && req.method === 'GET' ? { action: 'status', businessVersion: 1 }
    : req.method === 'POST' && action && action[1] !== 'css'
      ? { action: action[1], id: action[2], revision: action[3] } : null
  if (!params) return res.writeHead(404).end()
  const result = await client.call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, params)
  return result.ok ? res.end(JSON.stringify(result.value)) : res.writeHead(409).end()
}
