import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { expect, it, vi } from 'vitest'
import type { HarborRpcClient } from '../../../../cli/rpc-client/index.js'
import { servePlugins } from '../../../../cli/cmd-daemon/internal/plugin-assets.js'

it('negotiates effective state only for authenticated reads and rejects unversioned business writes', async () => {
  const call = vi.fn(async () => ({ ok: true, value: [] }))
  const end = vi.fn()
  const writeHead = vi.fn(() => ({ end }))
  const request = (method: string, url: string, authorization = 'Bearer local') =>
    servePlugins({ method, url, headers: { authorization } } as IncomingMessage,
      { setHeader: vi.fn(), writeHead, end } as unknown as ServerResponse, 'local', { call } as unknown as HarborRpcClient)
  await request('GET', '/api/plugins', 'Bearer invalid')
  expect(writeHead).toHaveBeenCalledWith(403)
  for (const path of ['', '/enable', '/disable', '/setEnabled/bot/' + 'a'.repeat(36)])
    await request('POST', '/api/plugins' + path)
  expect(call).not.toHaveBeenCalled()
  await request('GET', '/api/plugins')
  expect(call).toHaveBeenCalledExactlyOnceWith('daemon.plugins', { action: 'status', businessVersion: 1 })
})

it('requires bearer authentication and revision plus generation for business toggles', async () => {
  const { createServer } = await import('node:http')
  const row = { id: 'bot', revision: 'builtin', business: { version: 1, enabled: false, generation: 'g', execution: null } }
  const call = vi.fn(async () => ({ ok: true, value: [row] }))
  const server = createServer((req, res) => {
    void servePlugins(req, res, 'local', { call } as unknown as HarborRpcClient)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('No port')
    const url = 'http://127.0.0.1:' + addr.port + '/api/plugins'
    const headers = { Authorization: 'Bearer local' }
    expect(await (await fetch(url, { headers })).json()).toEqual([row])
    const body = JSON.stringify({ action: 'setEnabled', id: 'bot', businessVersion: 1,
      revision: 'builtin', generation: 'g', enabled: true })
    for (const path of ['', '/setEnabled/bot/builtin', '/enable/bot/builtin'])
      expect((await fetch(url + path, { method: 'POST', headers, body })).status).toBe(404)
    expect(call).toHaveBeenCalledTimes(1)
    const generation = 'b6f6dccb-ff05-40bb-9bcf-c77f75605ae6'
    const path = url + '/business/bot/builtin/' + generation + '/enable'
    expect((await fetch(path, { method: 'POST' })).status).toBe(403)
    expect((await fetch(path, { method: 'POST', headers })).status).toBe(200)
    expect(call).toHaveBeenLastCalledWith('daemon.plugins', {
      action: 'setEnabled', id: 'bot', revision: 'builtin', generation, enabled: true, businessVersion: 1
    })
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
