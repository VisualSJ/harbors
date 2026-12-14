import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
    const conflict = await runWorkbench({
      harborHome: home, flags: {}, json: false, positionals: []
    }, async () => { throw new Error('unexpected browser launch') }, pathToFileURL(home + '/'))
    expect(conflict.error?.message).toContain('is in use')
    expect((await fetch(link, { headers: { Origin: 'http://localhost:5173' } })).status).toBe(403)
    const response = await fetch(link)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const html = await response.text()
    expect(html).not.toContain(daemon.token)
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
