// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ResourceImage, ResourceVideo, ResourceAudio } from '../../../../frontend/markdown-renderer/index.js'

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  root = createRoot(host)
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:media')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
})
afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps the native media elements and releases a shared URL after the final view closes', async () => {
  const blob = new Blob(['sample'])
  await act(async () => root.render(<>
    <ResourceImage resource={blob} alt="image" />
    <ResourceVideo resource={blob} muted />
    <ResourceAudio resource={blob} />
  </>))
  expect(host.querySelectorAll('[src="blob:media"]')).toHaveLength(3)
  expect(host.querySelector('video')?.controls).toBe(true)
  expect(host.querySelector('audio')?.controls).toBe(true)
  expect(URL.createObjectURL).toHaveBeenCalledOnce()
  await act(async () => root.render(null))
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:media')
})

it('cancels the previous reader and ignores late responses when the source changes', async () => {
  let pending!: (file: { name: string; blob: Blob }) => void
  let previous!: AbortSignal
  const load = vi.fn((path: string, signal: AbortSignal) => {
    if (path === 'old') {
      previous = signal
      return new Promise<{ name: string; blob: Blob }>(resolve => { pending = resolve })
    }
    return Promise.resolve({ name: path, blob: new Blob(['new']) })
  })
  const reader = { forward: true, load }
  const view = (path: string) => <ResourceImage resource={{ reader, path, parentFile: 'notes.md' }} alt="sample" />
  await act(async () => root.render(view('old')))
  expect(host.querySelector('[aria-busy]')).toBeTruthy()
  await act(async () => root.render(view('new')))
  expect(previous.aborted).toBe(true)
  await act(async () => pending({ name: 'old', blob: new Blob(['old']) }))
  await act(async () => root.render(view('new')))
  expect(load).toHaveBeenCalledTimes(2)
  expect(load).toHaveBeenLastCalledWith('new', expect.anything(), 'notes.md', undefined, undefined, { autoInline: true })
  expect(URL.createObjectURL).toHaveBeenCalledOnce()
})

it('retries after a read failure without reusing an old URL', async () => {
  const load = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(new Blob(['ok']))
  await act(async () => root.render(<ResourceAudio resource={load} />))
  expect(host.querySelector('audio')).toBeNull()
  await act(async () => host.querySelector<HTMLElement>('v-button')!.click())
  expect(host.querySelector('audio')?.getAttribute('src')).toBe('blob:media')
  expect(load).toHaveBeenCalledTimes(2)
})
