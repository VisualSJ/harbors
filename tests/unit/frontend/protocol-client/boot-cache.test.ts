import { createHash } from 'node:crypto'
import { it, expect, vi } from 'vitest'
import { download } from '../../../../frontend/protocol-client/internal/boot-cache.js'

it('authenticates every launch before cache lookup and rejects foreign, excessive or corrupt assets', async () => {
  const id = 'b'.repeat(64)
  const files = ['app.js', 'app.css'].map((name) => ({
    name,
    size: 3,
    digest: createHash('sha256').update('abc').digest('hex')
  }))
  const manifest = { nodeId: id, version: '1', files }
  const request = vi
    .fn()
    .mockResolvedValueOnce({ ...manifest, nodeId: 'a'.repeat(64) })
    .mockResolvedValueOnce({ ...manifest, files: [{ ...files[0], size: 1e9 }, files[1]] })
    .mockResolvedValueOnce(manifest)
    .mockResolvedValueOnce({ index: 0, offset: 0, data: 'YWJk' })
    .mockResolvedValueOnce(manifest)
    .mockResolvedValueOnce({ index: 0, offset: 3, data: 'YWJj' })
  for (let i = 0; i < 4; i++) await expect(download(id, request)).rejects.toThrow('integrity')
  expect(request).toHaveBeenCalledTimes(6)
})

it('fails closed on a legacy channel without requesting an asset', async () => {
  const { session } = await import('../../../../frontend/protocol-client/internal/boot-channel.js')
  const send = vi.fn()
  const boot = session(
    {
      readyState: 1,
      negotiated: { capabilities: [], wireVersion: 1, maxFrameBytes: 4096 },
      send,
      close: vi.fn(),
      onmessage: null,
      onerror: null,
      onopen: null,
      onclose: null
    },
    vi.fn()
  )
  await expect(boot.hello()).rejects.toThrow('legacy')
  expect(send).not.toHaveBeenCalled()
})
