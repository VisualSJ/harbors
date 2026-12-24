// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { it, expect, vi } from 'vitest'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { useSessionQueue } from '../../../../frontend/state-agents/internal/composer.js'
it('discards a higher queue version from a previous side conversation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  const state = client.getConnectionSnapshot()
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue({ ...state, state: 'connected' })
  vi.spyOn(client, 'onConnectionState').mockReturnValue(() => {})
  const seen: string[] = []
  let finish!: () => void
  const delayed = new Promise<void>(resolve => { finish = resolve })
  vi.spyOn(client, 'call').mockImplementation(async (_method, params) => {
    const p = params as { sessionId: string; action: string }
    seen.push(p.sessionId)
    if (p.action === 'pause') await delayed
    return {
      ok: true,
      value: {
        version: p.sessionId === 'A' ? 7 : 1,
        turn: 1,
        items: p.sessionId === 'A' ? [{ content: 'A' }] : []
      }
    } as const
  })
  let count = 0
  let update!: ReturnType<typeof useSessionQueue>['update']
  function Probe({ id }: { id: string | null }) {
    const state = useSessionQueue(id, !!id, false)
    update = state.update
    count = state.queue?.items.length ?? 0
    return null
  }
  try {
    await act(async () => { root.render(<Probe id="A" />) })
    expect(count).toBe(1)
    let pending!: Promise<boolean>
    await act(async () => { pending = update('pause') })
    for (const id of [null, 'B'])
      await act(async () => {
        root.render(<Probe id={id} />)
      })
    expect(seen).toEqual(['A', 'A', 'B'])
    expect(count).toBe(0)
    await act(async () => {
      finish()
      expect(await pending).toBe(false)
    })
    expect(count).toBe(0)
  } finally {
    await act(async () => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
