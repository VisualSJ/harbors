import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { runDaemonCommand, runWorkbench } from '../../../../cli/cmd-daemon/index.js'

it('forwards POST /api/local-resource through the local workbench proxy and allows blob media in CSP', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-wb-localres-'))
  const input = { harborHome, positionals: [], json: false, flags: {} }
  const daemon = (subcommand: string, flags: Record<string, string | boolean> = {}) =>
    runDaemonCommand({ ...input, subcommand, flags })
  vi.stubEnv('HARBOR_WEB_PORT', '0')
  try {
    await writeFile(join(harborHome, 'index.html'), '<head><script src="/assets/app.js"></script></head>')
    expect((await daemon('start', { port: '0' })).exitCode).toBe(0)
    let link = ''
    const workbench = await runWorkbench(input, async (value) => { link = value }, pathToFileURL(harborHome + '/'))
    expect(workbench.exitCode).toBe(0)
    const origin = new URL(link).origin
    const pageRes = await fetch(link)
    expect(pageRes.headers.get('content-security-policy')).toContain("media-src 'self' blob:")
    const html = await pageRes.text()
    const token = /name="harbor-local" content="([^"]+)"/.exec(html)?.[1]
    if (!token) throw new Error('Missing workbench session grant')

    const endpoint = origin + '/api/local-resource'
    const body = new URLSearchParams({ sessionId: 'no-such-session', turnId: 't1', action: 'reveal', path: '/tmp/a.mp4' })

    // Missing/wrong auth -> 401
    expect((await fetch(endpoint, { method: 'POST', body })).status).toBe(401)
    // Wrong method -> 405
    expect((await fetch(endpoint, { method: 'GET', headers: { Authorization: 'Bearer ' + token } })).status).toBe(405)
    // Authenticated POST forwards to daemon and relays structured JSON error (not proxy-level empty 403)
    const forwarded = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    })
    expect([403, 404]).toContain(forwarded.status)
    const payload = (await forwarded.json()) as { error?: string }
    expect(typeof payload.error).toBe('string')
    expect(payload.error!.length).toBeGreaterThan(0)
  } finally {
    vi.unstubAllEnvs()
    await daemon('stop')
    await rm(harborHome, { recursive: true, force: true })
  }
}, 30000)
