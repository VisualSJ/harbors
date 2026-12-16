import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import type { PluginStatus } from '../../contracts/index.js'
import { runWorkbench } from '../../cli/cmd-daemon/index.js'
import { startHarborDaemon, type HarborDaemonHandle } from '../../server/index.js'
import * as platform from '../../server/bootstrap/internal/business-runtime.js'

// Observe actual registrations without adding a debug method to the daemon.
it('disables a builtin via authenticated Unix CLI and cold boots without orchestration jobs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-builtin-'))
  const jobs: string[] = []
  const create = platform.createBusinessRuntime
  const observer = vi.spyOn(platform, 'createBusinessRuntime').mockImplementation(definitions =>
    create(definitions.map(def => ({
      ...def,
      activate(scope) {
        def.activate({ ...scope, job(name, tick) {
          if (def.id === 'bot') jobs.push(name)
          scope.job(name, tick)
        } })
      }
    }))))
  const start = () => startHarborDaemon({ harborHome: home, wsHost: '127.0.0.1', wsPort: 0, nodeLoopbackOnly: true })
  const cli = async (...args: string[]) => {
    const result = await promisify(execFile)(process.execPath, ['scripts/plugins.mjs', ...args, '--home', home])
    return (JSON.parse(result.stdout) as PluginStatus[]).find(row => row.id === 'bot')!
  }
  vi.stubEnv('HARBOR_WEB_PORT', '0')
  let daemon: HarborDaemonHandle | undefined
  try {
    daemon = await start()
    const original = await cli('status', '--business')
    expect(original).toMatchObject({ revision: 'builtin', business: { enabled: true, execution: 1 } })
    expect(jobs).toEqual(['scheduler', 'reports'])
    const disabled = await cli('disable', 'bot')
    expect(disabled).toMatchObject({ revision: 'builtin', business: { enabled: false, execution: null } })
    expect(await cli('disable', 'bot')).toEqual(disabled)
    await daemon.shutdown()
    daemon = undefined
    jobs.length = 0
    daemon = await start()
    expect(await cli('status', '--business')).toEqual(disabled)
    expect(jobs).toEqual([])
    await writeFile(join(home, 'index.html'), '<head><script src="/assets/app.js"></script></head>')
    let link = ''
    const result = await runWorkbench({ harborHome: home, flags: {}, json: false, positionals: [] },
      async url => { link = url }, pathToFileURL(home + '/'))
    expect(result.exitCode).toBe(0)
    const token = /name="harbor-local" content="([^"]+)"/.exec(await (await fetch(link)).text())?.[1]
    if (!token) throw Error('No local workbench grant')
    const headers = { Authorization: 'Bearer ' + token }
    const url = new URL('/api/plugins', link)
    const rows = await (await fetch(url, { headers })).json() as PluginStatus[]
    expect(rows.find(row => row.id === 'bot')).toEqual(disabled)
    const body = JSON.stringify({ action: 'setEnabled', id: 'bot', businessVersion: 1,
      revision: disabled.revision, generation: disabled.business?.generation, enabled: true })
    expect((await fetch(url, { headers, method: 'POST', body })).status).toBe(404)
    expect(await cli('status', '--business')).toEqual(disabled)
    expect(jobs).toEqual([])
  } finally {
    observer.mockRestore()
    vi.unstubAllEnvs()
    await daemon?.shutdown()
    await rm(home, { recursive: true, force: true })
  }
}, 30000)
