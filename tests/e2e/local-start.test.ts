import { createHmac } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runWorkbench } from '../../cli/cmd-daemon/index.js'
import { startHarborDaemon } from '../../server/index.js'

beforeEach(() => { vi.stubEnv('HARBOR_WEB_PORT', '0') })
afterEach(() => { vi.unstubAllEnvs() })

it('opens a single-use local grant without exposing the daemon token or accepting other origins', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-start-'))
  const daemon = await startHarborDaemon({ harborHome: home, wsPort: 0 })
  try {
    await writeFile(join(home, 'index.html'), '<head><script src="/assets/app.js"></script></head>')
    let link = ''
    const result = await runWorkbench({
      harborHome: home, flags: {}, json: false, positionals: []
    }, async url => { link = url }, pathToFileURL(home + '/'))
    expect(result.exitCode).toBe(0)
    expect(result.data).toEqual({ wsUrl: daemon.metadata.wsUrl })
    expect(JSON.stringify(result)).not.toContain(daemon.token)
    expect(link).not.toContain(daemon.token)
    vi.stubEnv('HARBOR_WEB_PORT', new URL(link).port)
    let reopened = ''
    const existing = await runWorkbench({
      harborHome: home, flags: {}, json: false, positionals: []
    }, async url => { reopened = url }, pathToFileURL(home + '/'))
    expect(existing.exitCode).toBe(0)
    expect(new URL(reopened).origin).toBe(new URL(link).origin)
    expect(reopened).not.toBe(link)
    expect((await fetch(reopened)).status).toBe(200)
    expect((await fetch(reopened)).status).toBe(404)
    const origin = new URL(link).origin
    expect((await fetch(origin + '/api/open', { method: 'POST', headers: {
      Origin: origin, 'X-Harbor-Nonce': '0'.repeat(64)
    } })).status).toBe(403)
    expect((await fetch(link, { headers: { Origin: 'http://localhost:5173' } })).status).toBe(403)
    const response = await fetch(link)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const html = await response.text()
    expect(html).not.toContain(daemon.token)
    const grant = /name="harbor-local" content="([^"]+)"/.exec(html)?.[1]
    const attachment = origin + '/api/sessions/unknown/attachments'
    expect((await fetch(attachment, { method: 'POST' })).status).toBe(401)
    const headers = { Authorization: 'Bearer ' + grant, Origin: origin }
    expect((await fetch(attachment, { method: 'POST', headers })).status).toBe(404)
    expect((await fetch(attachment, { method: 'POST', headers: { ...headers, Origin: 'http://localhost:5173' } })).status).toBe(403)
    expect(html).toMatch(/name="harbor-local" content="[a-f0-9]{64}"/)
    expect((await fetch(link)).status).toBe(404)
    expect(await (await fetch(new URL('/', link))).text()).toContain('name="harbor-local" content=""')
  } finally {
    await daemon.shutdown()
    await rm(home, { recursive: true, force: true })
  }
})

it('normalizes wildcard daemon wsHost (0.0.0.0) to 127.0.0.1 in harbor start workbench', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-start-wildcard-'))
  const daemon = await startHarborDaemon({ harborHome: home, wsHost: '0.0.0.0', wsPort: 0 })
  try {
    expect(daemon.metadata.wsUrl).toMatch(/^ws:\/\/0\.0\.0\.0:\d+\/ws$/)
    await writeFile(join(home, 'index.html'), '<head><script src="./assets/app.js"></script></head>')
    let link = ''
    const result = await runWorkbench(
      { harborHome: home, flags: {}, json: false, positionals: [] },
      async (url) => {
        link = url
      },
      pathToFileURL(home + '/')
    )
    expect(result.exitCode).toBe(0)
    const expectedPort = new URL(daemon.metadata.wsUrl).port
    expect(result.data).toEqual({ wsUrl: `ws://127.0.0.1:${expectedPort}/ws` })
    const response = await fetch(link)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('src="/assets/app.js"')
  } finally {
    await daemon.shutdown()
    await rm(home, { recursive: true, force: true })
  }
})

it('does not open or send credentials to an unrelated process on the workbench port', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-unrelated-'))
  const daemon = await startHarborDaemon({ harborHome: home, wsPort: 0 })
  let received = ''
  const server = createServer((req, res) => {
    received = JSON.stringify([req.url, req.headers])
    res.writeHead(204, { 'X-Harbor-Proof': 'incorrect' }).end()
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('missing port')
    vi.stubEnv('HARBOR_WEB_PORT', String(address.port))
    await writeFile(join(home, 'index.html'), '<head><script src="/assets/app.js"></script></head>')
    const open = vi.fn(async () => {})
    const result = await runWorkbench({
      harborHome: home, flags: {}, json: false, positionals: []
    }, open, pathToFileURL(home + '/'))
    expect(result.error?.message).toContain('in use')
    expect(open).not.toHaveBeenCalled()
    expect(received).toContain('x-harbor-nonce')
    expect(received).not.toContain(daemon.token)
    expect(received).not.toContain('authorization')
  } finally {
    server.close()
    await daemon.shutdown()
    await rm(home, { recursive: true, force: true })
  }
})

it('requires local confirmation, remembers the browser and rejects wrong origins and stale proofs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-browser-'))
  const daemon = await startHarborDaemon({ harborHome: home, wsPort: 0 })
  let approve!: (value: boolean) => void
  const confirm = vi.fn((_code: string) => new Promise<boolean>(resolve => { approve = resolve }))
  try {
    await writeFile(join(home, 'index.html'), '<head><script src="/assets/app.js"></script></head>')
    let link = ''
    const result = await runWorkbench({
      harborHome: home, flags: {}, json: false, positionals: []
    }, async url => { link = url }, pathToFileURL(home + '/'), confirm)
    expect(result.exitCode).toBe(0)
    const origin = new URL(link).origin
    const root = await (await fetch(origin)).text()
    expect(root).toContain('data-browser=""')
    const scope = /data-scope="([^"]+)"/.exec(root)![1]!
    const url = origin + '/api/local-browser'
    const headers = { Origin: origin, 'X-Harbor-Scope': scope }
    const post = (values: Record<string, string>) => fetch(url, { method: 'POST', headers: { ...headers, ...values } })
    const request = { 'X-Harbor-Confirm': '012345' }
    expect((await post({ ...request, Origin: 'http://localhost:5173' })).status).toBe(403)
    expect((await post({ ...request, 'X-Harbor-Scope': 'other' })).status).toBe(412)
    expect((await post({ 'X-Harbor-Confirm': '123' })).status).toBe(400)
    expect(confirm).not.toHaveBeenCalled()
    const denied = post(request)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith('012345'))
    expect((await post(request)).status).toBe(409)
    approve(false)
    expect((await denied).status).toBe(403)
    const permitted = post(request)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    approve(true)
    const { session, browser } = await (await permitted).json() as { session: string; browser: string }
    expect(session).toMatch(/^[a-f0-9]{64}$/)
    expect(session).not.toBe(daemon.token)
    expect(browser).not.toContain(daemon.token)
    const [id, secret] = browser.split('.')
    const challenge = await (await fetch(url, { headers })).text()
    const prove = (nonce: string) => post({
      'X-Harbor-Proof': id + '.' + createHmac('sha256', Buffer.from(secret!, 'hex')).update(nonce).digest('hex')
    })
    expect((await prove('previous challenge')).status).toBe(401)
    expect(await (await prove(challenge)).json()).toEqual({ session })
    expect(confirm).toHaveBeenCalledTimes(2)
  } finally {
    await daemon.shutdown()
    await rm(home, { recursive: true, force: true })
  }
})
