// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHarborError, err, ok } from '@harbor/contracts'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore, createEmptyAgentSession } from '../../../../frontend/state-agents/index.js'
import { AgentChatPane } from '../../../../frontend/feature-agent-chat/internal/AgentChatPane.js'
import { TurnView } from '../../../../frontend/feature-agent-chat/internal/TurnView.js'

const image = { id: 'pic', name: 'shot.png', mimeType: 'image/png', kind: 'image' as const, size: 12 }
const file = { id: 'doc', name: 'review.md', mimeType: 'text/markdown', kind: 'file' as const, size: 2048 }
const screenshot = new File(['pic'], image.name, { type: image.mimeType })
const upload = vi.fn(useAgentsStore.getState().uploadAttachment)
const spySend = () => vi.spyOn(sharedProtocolClient, 'sendAgentTurn')
let send: ReturnType<typeof spySend>
const load = vi.fn(useAgentsStore.getState().loadAttachmentBlob)
const revoke = vi.fn()
let root: Root
const find = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!
const submit = () => find('.hb-chat__primary-btn--send')

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revoke)
  send = vi.spyOn(sharedProtocolClient, 'sendAgentTurn').mockResolvedValue(ok({}))
  root = createRoot(document.body.appendChild(document.createElement('div')))
  upload.mockResolvedValue({ ok: true, value: image })
  load.mockResolvedValue({ ok: true, value: { blob: new Blob(), contentType: image.mimeType } })
  useAgentsStore.setState({
    chatAttachmentsSupported: true, uploadAttachment: upload, loadAttachmentBlob: load
  })
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  useAgentsStore.getState().reset()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

async function pane(images = true, id = 's') {
  await act(async () => {
    const session = createEmptyAgentSession(id, 'w', { mode: 'structured', attachmentCapabilities: { files: true, images } })
    useAgentsStore.setState({ bySession: { [id]: session } })
    root.render(<AgentChatPane sessionId={id} />)
  })
}

async function transfer(type: 'change' | 'paste' | 'drop', input = screenshot, text = '') {
  const data = new DataTransfer()
  data.items.add(input)
  if (text) data.setData('text/plain', text)
  const event = new Event(type, { bubbles: true, cancelable: true })
  const target = type === 'change' ? find('input[type=file]') : find('textarea')
  if (type === 'change') Object.defineProperty(target, 'files', { value: data.files, configurable: true })
  else Object.assign(event, { clipboardData: data, dataTransfer: data })
  await act(async () => { target.dispatchEvent(event) })
  return event
}

it.each(['change', 'paste', 'drop'] as const)('uploads on %s and submits attachments without text', async type => {
  await pane()
  expect(find('input').getAttribute('accept')).toContain('image/png')
  expect(submit().disabled).toBe(true)
  const event = await transfer(type)
  if (type === 'drop') expect(event.defaultPrevented).toBe(true)
  expect(upload).toHaveBeenCalledWith('s', screenshot, expect.any(AbortSignal))
  expect(submit().disabled).toBe(false)
  await act(async () => {
    if (type === 'paste') find('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    else submit().click()
  })
  expect(send).toHaveBeenCalledWith(
    's',
    '',
    expect.objectContaining({
      attachments: [{ id: 'pic' }],
      enqueue: true,
      clientMessageId: expect.any(String)
    })
  )
})

it('rejects unsupported images without consuming text and hides the picker on legacy connections', async () => {
  await pane(false)
  expect((await transfer('paste', screenshot, 'notes')).defaultPrevented).toBe(false)
  expect(find('[role=alert]').textContent).toContain('does not support images')
  await transfer('drop')
  await transfer('change')
  expect(upload).not.toHaveBeenCalled()
  expect(submit().disabled).toBe(true)
  act(() => useAgentsStore.setState({ chatAttachmentsSupported: false }))
  expect(find('input')).toBeNull()
})

it('blocks failed uploads, retries, preserves the draft across tabs and releases previews', async () => {
  await pane()
  upload.mockResolvedValueOnce({ ok: false, error: { code: 'UNAVAILABLE', message: 'large', details: { status: 413 } } })
  await transfer('change')
  expect(submit().disabled).toBe(true)
  expect(find('.hb-chat__chip').textContent).toContain('File too large')
  await act(async () => find('[aria-label="Retry upload"]').click())
  expect(upload).toHaveBeenCalledTimes(2)
  await pane(true, 'other')
  expect(revoke).toHaveBeenCalledWith('blob:preview')
  expect(submit().disabled).toBe(true)
  await pane()
  expect(submit().disabled).toBe(false)
  act(() => find('[aria-label="Remove"]').click())
  expect(revoke).toHaveBeenCalledTimes(2)
  expect(submit().disabled).toBe(true)
})

it('renders an attachment-only bubble, enlarges the fetched image and previews/downloads a file in unified lightbox', async () => {
  let filename = ''
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    filename = this.download
  })
  load.mockImplementation(async (_sid, id) =>
    id === 'doc'
      ? { ok: true, value: { blob: new Blob(['# Review Note'], { type: 'text/markdown' }), contentType: 'text/markdown', filename: 'review.md' } }
      : { ok: true, value: { blob: new Blob(['img'], { type: image.mimeType }), contentType: image.mimeType } }
  )
  await act(async () => root.render(<TurnView sessionId="s" active={false} turn={{
    turnId: 't', messages: [], tools: [], status: 'completed', startedAtMs: 1, attachments: [image, file]
  }} />))
  expect(find('.hb-chat__user-bubble').textContent).toContain('2.0 KiB')
  expect(load).toHaveBeenCalledTimes(1)
  expect(load).toHaveBeenCalledWith('s', 'pic', expect.any(AbortSignal))
  await act(async () => find('.hb-chat__thumbnail').click())
  expect(find('.hb-chat__preview').getAttribute('src')).toBe('blob:preview')
  expect(document.querySelector('.hb-modal--xl')).not.toBeNull()
  await act(async () => find('[aria-label="Close"]').click())

  // Clicking file attachment chip opens unified lightbox instead of blindly downloading
  await act(async () => {
    find('v-button.hb-chat__chip').click()
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(load).toHaveBeenCalledWith('s', 'doc', expect.any(AbortSignal))
  expect(click).not.toHaveBeenCalled()
  expect(document.querySelector('.hb-modal--xl')?.textContent).toContain('Review Note')
  const downloadAnchor = document.querySelector<HTMLAnchorElement>('a[download="review.md"]')!
  expect(downloadAnchor).not.toBeNull()
  act(() => downloadAnchor.click())
  expect(click).toHaveBeenCalledOnce()
  expect(filename).toBe('review.md')
  await act(async () => root.render(null))
  expect(revoke).toHaveBeenCalledWith('blob:preview')
})

it('blocks Enter while uploading and ignores completion after removal', async () => {
  await pane()
  let done!: () => void
  upload.mockImplementationOnce(() => new Promise(resolve => {
    done = () => resolve({ ok: true, value: image })
  }))
  await transfer('paste')
  expect(submit().disabled).toBe(true)
  act(() => { find('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  expect(send).not.toHaveBeenCalled()
  act(() => find('[aria-label="Remove"]').click())
  expect(upload.mock.calls[0]![2]?.aborted).toBe(true)
  await act(async () => done())
  expect(find('.hb-chat__chip')).toBeNull()
})

it('validates type, count, per-item and aggregate size before uploading', async () => {
  await pane()
  const sized = (name: string, size: number) => Object.defineProperty(new File(['data'], name), 'size', { value: size })
  await transfer('drop', sized('bad.exe', 2))
  expect(find('[role=alert]').textContent).toContain('Unsupported')
  await transfer('drop', sized('huge.png', 4194305))
  expect(find('[role=alert]').textContent).toContain('4 MiB')
  await transfer('change', sized('huge.txt', 10485761))
  expect(find('[role=alert]').textContent).toContain('10 MiB')
  expect(upload).not.toHaveBeenCalled()
  upload.mockResolvedValue({ ok: true, value: file })
  await transfer('change', sized('a.txt', 10485760))
  await transfer('change', sized('b.txt', 10485760))
  await transfer('paste')
  expect(find('[role=alert]').textContent).toContain('20 MiB')
  await pane(true, 'new')
  for (let i = 0; i < 9; i++) await transfer('drop')
  expect(find('[role=alert]').textContent).toContain('8 attachments')
  expect(upload).toHaveBeenCalledTimes(10)
})

it('retains the filename when a history attachment is missing', async () => {
  load.mockResolvedValue({ ok: false, error: { code: 'UNAVAILABLE', message: 'gone' } })
  await act(async () => root.render(<TurnView sessionId="s" active={false} turn={{
    turnId: 't', messages: [], tools: [], status: 'completed', startedAtMs: 1, attachments: [image, file]
  }} />))
  await act(async () => {
    find('v-button.hb-chat__chip').click()
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(find('.hb-chat__user-bubble').textContent).toContain('shot.png · Attachment unavailable')
  expect(find('.hb-chat__user-bubble').textContent).toContain('review.md · Attachment unavailable')
})

it('loads nearby images only and retries failed requests', async () => {
  let change!: (entries: { isIntersecting: boolean }[]) => void
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: typeof change) { change = cb }
    observe() {}
    disconnect() {}
  })
  load.mockResolvedValueOnce({ ok: false, error: { code: 'UNAVAILABLE', message: 'offline' } })
  await act(async () => root.render(<TurnView sessionId="s" active={false} turn={{
    turnId: 't', messages: [], tools: [], status: 'completed', startedAtMs: 1, attachments: [image]
  }} />))
  expect(load).not.toHaveBeenCalled()
  await act(async () => change([{ isIntersecting: true }]))
  await act(async () => find('.hb-chat__missing').click())
  expect(load).toHaveBeenCalledTimes(2)
  expect(find('.hb-chat__thumbnail img')).toBeTruthy()
  await act(async () => change([{ isIntersecting: false }]))
  expect(revoke).toHaveBeenCalledWith('blob:preview')
})

it('explains when the agent must read a file by path', async () => {
  await pane()
  const pdf = { ...file, name: 'report.pdf', mimeType: 'application/pdf' }
  upload.mockResolvedValueOnce({ ok: true, value: pdf })
  await transfer('change', new File(['%PDF-1.4'], pdf.name, { type: pdf.mimeType }))
  expect(find('.hb-chat__chip').textContent).toContain('Agent needs file access')
})

it('keeps drafts separate across sessions and clears only acknowledged text', async () => {
  const input = () => document.querySelector('textarea')!
  const type = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), value)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
  await pane(true, 'draft1')
  type('hello')
  await pane(true, 'draft2')
  expect(input().value).toBe('')
  await pane(true, 'draft1')
  expect(input().value).toBe('hello')
  send.mockResolvedValueOnce(err(createHarborError('UNAVAILABLE', 'offline')))
  await act(async () => submit().click())
  expect(input().value).toBe('')
  const returnToInput = Array.from(document.querySelectorAll<HTMLButtonElement>('.hb-chat__optimistic-actions :is(button, v-button)'))
    .find((btn) => btn.textContent?.includes('Return to input') || btn.textContent?.includes('退回输入框'))!
  expect(returnToInput).toBeTruthy()
  await act(async () => returnToInput.click())
  expect(input().value).toBe('hello')
  await act(async () => submit().click())
  await pane(true, 'draft2')
  await pane(true, 'draft1')
  expect(input().value).toBe('')
})

it('opens large image preview modal from pending DraftChip without affecting text draft or sibling retry/remove buttons', async () => {
  await pane()
  const input = () => document.querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), 'Keep my draft')
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })

  // Image draft chip exposes preview button with chat.previewImage title
  await transfer('change', screenshot)
  const previewBtn = find('.hb-chat__chip-preview')
  expect(previewBtn).not.toBeNull()
  expect(previewBtn.getAttribute('title')).toBe('Enlarge image')
  expect(document.querySelector('.hb-chat__preview')).toBeNull()

  // Clicking preview area opens unified xl Modal with full preview image
  await act(async () => {
    previewBtn.click()
    await Promise.resolve()
  })
  const previewImg = document.querySelector<HTMLImageElement>('.hb-chat__preview')!
  expect(previewImg).not.toBeNull()
  expect(previewImg.getAttribute('src')).toBe('blob:preview')
  expect(previewImg.getAttribute('alt')).toBe('shot.png')
  expect(document.querySelector('.hb-modal--xl')?.textContent).toContain('shot.png')

  // Closing preview modal via Escape keeps draft text and pending attachment intact
  await act(async () => {
    document.querySelector('dialog[open]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(document.querySelector('.hb-chat__preview')).toBeNull()
  expect(input().value).toBe('Keep my draft')
  expect(find('.hb-chat__chip-preview')).not.toBeNull()

  // Non-image file chip ALSO renders preview button opening unified lightbox, and remove button stays independent
  upload.mockResolvedValueOnce({ ok: true, value: file })
  await transfer('change', new File(['# doc Heading'], file.name, { type: file.mimeType }))
  const chips = [...document.querySelectorAll('.hb-chat__chip')]
  expect(chips).toHaveLength(2)
  const filePreviewBtn = chips[1]!.querySelector<HTMLButtonElement>('.hb-chat__chip-preview')!
  expect(filePreviewBtn).not.toBeNull()
  await act(async () => {
    filePreviewBtn.click()
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(document.querySelector('.hb-modal--xl')?.textContent).toContain('doc Heading')
  await act(async () => {
    document.querySelector('dialog[open]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })

  await act(async () => {
    chips[0]!.querySelector<HTMLButtonElement>('[aria-label="Remove"]')!.click()
  })
  expect(document.querySelector('.hb-chat__preview')).toBeNull()
  expect(document.querySelectorAll('.hb-chat__chip')).toHaveLength(1)
  expect(input().value).toBe('Keep my draft')
})
