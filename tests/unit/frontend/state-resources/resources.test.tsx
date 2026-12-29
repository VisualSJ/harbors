// @vitest-environment happy-dom
import { renderToString } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { ResourcePool, sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { useResources } from '../../../../frontend/state-resources/index.js'
import { acquireMediaUrl, releaseMediaUrl } from '../../../../frontend/markdown-renderer/index.js'

function reader(host = 'one', turnId = 'turn') {
  let result!: ReturnType<typeof useResources>
  function Consumer() {
    result = useResources({ host, turnId, sessionId: 'session' })
    return null
  }
  renderToString(<Consumer />)
  return result
}

afterEach(() => {
  client.disconnect()
  vi.restoreAllMocks()
})

it('shares transfers, replays progress and aborts only after the last consumer leaves', async () => {
  const pool = new ResourcePool<string>()
  const a = new AbortController()
  const b = new AbortController()
  let transport!: AbortSignal
  const start = vi.fn((signal: AbortSignal, report: (n: number, total: number) => void) => {
    transport = signal
    report(1, 2)
    return new Promise<string>(() => {})
  })
  const first = pool.read('key', a.signal, start)
  await Promise.resolve()
  const progress = vi.fn()
  const second = pool.read('key', b.signal, start, progress)
  expect(progress).toHaveBeenCalledWith(1, 2)
  a.abort()
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  expect(transport.aborted).toBe(false)
  b.abort()
  await expect(second).rejects.toMatchObject({ name: 'AbortError' })
  expect(transport.aborted).toBe(true)
  expect(start).toHaveBeenCalledTimes(1)
  await expect(pool.read('key', undefined, async () => 'retry')).resolves.toBe('retry')
})

it('revalidates cached media, partitions scope and policy, and rejects revoked reads', async () => {
  let revision = 'a'
  let allowed = true
  let downloads = 0
  const call = vi.spyOn(client, 'callHost').mockImplementation(async (_host, _method, params) => {
    if (!allowed) return { ok: false, error: { code: 'UNAUTHORIZED', message: 'revoked' } }
    const { metaOnly } = params as { metaOnly?: boolean }
    if (!metaOnly) downloads++
    return { ok: true, value: { data: metaOnly ? '' : btoa(revision), size: 1, revision,
      mime: 'video/mp4', name: 'clip.mp4', kind: 'video' } }
  })
  const signal = new AbortController().signal
  const r = reader()
  const load = () => r.load('clip.mp4', signal)
  const [first, second] = await Promise.all([load(), load()])
  expect(first.blob).toBe(second.blob)
  expect(call).toHaveBeenCalledTimes(1)
  expect((await load()).blob).toBe(first.blob)
  expect(downloads).toBe(1)
  await reader('two').load('clip.mp4', signal)
  await reader('one', 'other').load('clip.mp4', signal)
  await r.load('clip.mp4', signal, 'doc.md')
  await r.load('clip.mp4', signal, undefined, undefined, undefined, { autoInline: true })
  expect(downloads).toBe(5)
  revision = 'b'
  expect(await (await load()).blob.text()).toBe('b')
  allowed = false
  await expect(load()).rejects.toThrow('revoked')
  allowed = true
  client.disconnect()
  await load()
  expect(downloads).toBe(7)
})

it('keeps the same object URL until the last preview releases it', () => {
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:clip')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const blob = new Blob(['video'])
  const first = acquireMediaUrl(blob)
  const second = acquireMediaUrl(blob)
  expect(create).toHaveBeenCalledOnce()
  releaseMediaUrl(first)
  expect(revoke).not.toHaveBeenCalled()
  releaseMediaUrl(second)
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:clip')
})

it('rechecks fresh image snapshots and rejects a version change during transfer', async () => {
  const file = { size: 2, mime: 'image/png', name: 'a.png', kind: 'image' as const }
  const seed = { ...file, revision: 'original' }
  const call = vi.spyOn(client, 'callHost').mockImplementation(async (_host, _method, params) => {
    const { offset, metaOnly, path } = params as { offset: number; metaOnly?: boolean; path: string }
    const changed = (path === 'late.png' && offset > 0) || (path === 'stale.png' && metaOnly)
    return { ok: true, value: { ...file, revision: changed ? 'changed' : 'snapshot', data: metaOnly ? '' : btoa('a') } }
  })
  const read = (path: string) => reader().load(path, new AbortController().signal, undefined, undefined, seed)
  expect(await (await read('a.png')).blob.text()).toBe('aa')
  expect(call).toHaveBeenCalledTimes(3)
  await expect(read('late.png')).rejects.toThrow('文件已变化')
  await expect(read('stale.png')).rejects.toThrow('文件已变化')
})
