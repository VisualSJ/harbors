import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { startHarborDaemon, type HarborDaemonHandle } from '../../../../server/index.js'

describe('bootstrap headless startup and environment configuration', () => {
  let daemon: HarborDaemonHandle | null = null
  let harborHome: string | null = null

  afterEach(async () => {
    vi.unstubAllEnvs()
    if (daemon) {
      await daemon.shutdown()
      daemon = null
    }
    if (harborHome) {
      rmSync(harborHome, { recursive: true, force: true })
      harborHome = null
    }
  })

  it('starts headlessly without frontend/dist and reads HARBOR_WS_HOST, HARBOR_WS_PORT, and HARBOR_ALLOWED_ORIGINS', async () => {
    harborHome = mkdtempSync(join(tmpdir(), 'harbor-bootstrap-env-'))
    vi.stubEnv('HARBOR_WS_HOST', '0.0.0.0')
    vi.stubEnv('HARBOR_WS_PORT', '0')
    vi.stubEnv('HARBOR_ALLOWED_ORIGINS', ' https://workbench.example.com , file:// , ')

    daemon = await startHarborDaemon({
      harborHome,
      frontendDistDir: join(harborHome, 'nonexistent-frontend-dist')
    })

    expect(daemon.metadata.wsUrl).toMatch(/^ws:\/\/0\.0\.0\.0:\d+\/ws$/)
    const port = new URL(daemon.metadata.wsUrl).port
    const connectUrl = `ws://127.0.0.1:${port}/ws`

    const allowedWs = new WebSocket(connectUrl, { origin: 'https://workbench.example.com' })
    await once(allowedWs, 'open')
    allowedWs.close()

    const fileOriginWs = new WebSocket(connectUrl, { origin: 'null' })
    await once(fileOriginWs, 'open')
    fileOriginWs.close()

    const blockedWs = new WebSocket(connectUrl, { origin: 'https://evil.example.com' })
    await expect(once(blockedWs, 'open')).rejects.toThrow('401')
  })

  it('rejects invalid HARBOR_WS_PORT values cleanly', async () => {
    harborHome = mkdtempSync(join(tmpdir(), 'harbor-bootstrap-badport-'))
    vi.stubEnv('HARBOR_WS_PORT', 'not-a-port')

    await expect(startHarborDaemon({ harborHome })).rejects.toThrow(/HARBOR_WS_PORT/)
  })
})
