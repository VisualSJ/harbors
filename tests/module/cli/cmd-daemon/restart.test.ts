import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebSocket } from 'ws'
import { expect, it, vi } from 'vitest'
import { COMPAT_PROTOCOL_TAG, encodeJsonFrame, FRAME_KIND, PROTOCOL_VERSION, RPC_METHOD, FrameDecoder, decodeJsonPayload } from '@harbor/contracts'
import { runDaemonCommand, runWorkbench } from '../../../../cli/cmd-daemon/index.js'

async function hello(origin: string, token: string) {
  const frame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
    id: 'check', method: RPC_METHOD.HELLO,
    params: { compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: PROTOCOL_VERSION, clientKind: 'frontend', token, capabilities: [] }
  })
  if (!frame.ok) throw new Error(frame.error.message)
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { origin })
  try {
    return await new Promise<boolean>((resolve) => {
      ws.on('open', () => ws.send(frame.value))
      ws.on('error', () => resolve(false))
      ws.on('close', () => resolve(false))
      ws.on('message', bytes => {
        const frames = new FrameDecoder().push(bytes as Buffer)
        const first = frames.ok && frames.value[0]
        if (!first) return resolve(false)
        const reply = decodeJsonPayload<{ result?: unknown }>(first.payload)
        resolve(reply.ok && Boolean(reply.value.result))
      })
    })
  } finally {
    ws.terminate()
  }
}

it('keeps the same workbench and grant through daemon restart and cleans up a preserved host', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-restart-'))
  const input = { harborHome, positionals: [], json: false, flags: {} }
  const daemon = (subcommand: string, flags: Record<string, string | boolean> = {}) =>
    runDaemonCommand({ ...input, subcommand, flags })
  vi.stubEnv('HARBOR_WEB_PORT', '0')
  try {
    await writeFile(join(harborHome, 'index.html'), '<head><script src="/assets/app.js"></script></head>')
    expect((await daemon('start', { port: '0' })).exitCode).toBe(0)
    let link = ''
    const workbench = await runWorkbench(input, async value => { link = value }, pathToFileURL(harborHome + '/'))
    expect(workbench.exitCode).toBe(0)
    const origin = new URL(link).origin
    const token = /name="harbor-local" content="([^"]+)"/.exec(await (await fetch(link)).text())?.[1]
    if (!token) throw new Error('Missing grant')
    expect(await hello(origin, '0'.repeat(64))).toBe(false)
    expect(await hello(origin, token)).toBe(true)
    expect((await daemon('restart', { port: '0' })).exitCode).toBe(0)
    await vi.waitFor(async () => expect(await hello(origin, token)).toBe(true), { timeout: 5000 })
    expect((await daemon('stop', { preserve: true })).exitCode).toBe(0)
    expect((await daemon('stop')).data).toMatchObject({ stoppedProcessHost: true })
    await vi.waitFor(async () => { expect(await fetch(origin).then(() => true, () => false)).toBe(false) }, { timeout: 3000 })
  } finally {
    vi.unstubAllEnvs()
    await daemon('stop')
    await rm(harborHome, { recursive: true, force: true })
  }
}, 30000)
