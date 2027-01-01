import { it, expect, vi, afterEach } from 'vitest'
import {
  encodeFrame,
  FRAME_KIND as K,
  packAttachment,
  encodePtyWritePayload,
  encodePtyFlowPayload,
  encodePtyFencedWritePayload
} from '@harbor/contracts'
import { frame } from '../../../../frontend/protocol-client/internal/boot-channel.js'
const { auth, session, download } = vi.hoisted(() => ({ auth: vi.fn(), session: vi.fn(), download: vi.fn() }))
vi.mock('../../../../frontend/protocol-client/internal/boot-channel.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  authenticate: auth,
  session
}))
vi.mock('../../../../frontend/protocol-client/internal/boot-cache.js', () => ({ download }))
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
async function launch(mode = '') {
  vi.resetModules()
  vi.useFakeTimers()
  if (mode === 'watch') vi.spyOn(globalThis, 'setTimeout')
  const events: Record<string, (e?: unknown) => void> = {}
  const listen = (key: string, f: () => void) => {
    events[key] = f
  }
  vi.stubGlobal('navigator', { language: mode === 'zh' ? 'zh-CN' : 'en' })
  const status = { textContent: '', dataset: {} }
  const anchor = {}
  const dialog = { append: vi.fn(), showModal: vi.fn(), setAttribute: vi.fn() }
  const retry = { onclick: vi.fn(), after: vi.fn(), hidden: true }
  const post = vi.fn()
  const iframe = {
    inert: false,
    onclick: vi.fn(),
    onload: vi.fn(),
    remove: vi.fn(),
    sandbox: { add: vi.fn() },
    contentWindow: { postMessage: post }
  }
  const reload = vi.fn()
  const socket = { readyState: 1, send: vi.fn(), negotiated: { maxFrameBytes: 4096 } }
  const ports: Array<{
    onmessage: (event: unknown) => Promise<void>
    postMessage: ReturnType<typeof vi.fn>
  }> = []
  vi.stubGlobal(
    'MessageChannel',
    class {
      port1 = { onmessage: vi.fn(), postMessage: vi.fn(), close: vi.fn() }
      port2 = {}
      constructor() {
        ports.push(this.port1)
      }
    }
  )
  vi.stubGlobal('BOOT_LOADER', 'fixed')
  vi.stubGlobal('location', { reload, host: 'host', hash: '#pair=x' })
  vi.stubGlobal('window', { addEventListener: listen, removeEventListener: vi.fn() })
  vi.stubGlobal('document', {
    hidden: mode === "hidden", addEventListener: listen, removeEventListener: vi.fn(),
    querySelector: (s: string) => (s === 'output' ? status : s === 'button' ? retry : null),
    createElement: (tag: string) => {
      if (tag === 'dialog') return dialog
      if (tag === 'a') return anchor
      if (tag === 'iframe') return iframe
      if (tag === 'button') return { setAttribute: vi.fn(), remove: vi.fn() }
      return { append: vi.fn() }
    },
    documentElement: {}, body: { dataset: {}, append: vi.fn() }
  })
  vi.stubGlobal(
    'confirm',
    vi.fn(() => false)
  )
  auth.mockResolvedValue({ id: 'host', socket })
  if (mode === 'network') {
    const values = new Map()
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => values.get(k), setItem: (k: string, v: string) => values.set(k, v) })
    auth.mockRejectedValueOnce(Error('Hub WebSocket unavailable'))
  }
  if (mode === 'protocol') auth.mockRejectedValueOnce(Error('Hub connection closed (4002)'))
  if (mode === 'restart') auth.mockRejectedValueOnce(Error('Hub connection closed (1012)'))
  if (mode === 'admission') auth.mockRejectedValueOnce(Error('admission'))
  if (['access', 'interrupted', 'target'].includes(mode)) auth.mockRejectedValueOnce(Error(mode))
  if (mode === 'retain') {
    location.hash = ''
    const values = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key)
    })
  }
  const grant = { approvedAtMs: 1 }
  const close = vi.fn()
  const approvals = vi.fn(async () => ({
    sessionId: 's', pendingApprovals: [
      { sessionId: 's', event: { type: 'approval.requested', requestId: 'r', action: 'read', title: 'review' } }
    ]
  }))
  const attach = vi.fn()
  session.mockImplementation((_s, end) => {
    close.mockImplementation(end)
    return {
      close,
      attach,
      approvals,
      hello: async () => mode === 'slow'
        ? new Promise((_, reject) => setTimeout(() => reject(Error('offline')), 12000))
        : ({
        capabilities: ['a'],
        deviceId: 'id',
        ...grant,
        bootId: mode === 'expired-invalid' ? null : mode === 'missing' ? undefined : mode === 'invalid' ? 'bad' : '11111111-1111-4111-8111-111111111111',
        expiresAtMs: mode.startsWith('expired') ? 1 : mode === 'finite' ? Date.now() + 200 : mode === 'retain' ? Date.now() + 60000 : undefined
      })
    }
  })
  download.mockImplementation(async () => {
    if (mode === 'bad') throw Error('unexpected')
    if (mode === 'transfer' || mode === 'integrity') throw Error(mode)
    if (mode === 'disconnect') socket.readyState = 3
    return { saved: mode !== 'memory', version: 'v1', key: 'manifest', files: [1, 2] }
  })
  if (mode === 'hidden' || mode === 'invalid') {
    location.hash = ''
  }
  await import('../../../../frontend/protocol-client/internal/boot.js')
  await vi.advanceTimersByTimeAsync(0)
  let seq = 0
  const send = (bytes: Uint8Array) => ports[0]!.onmessage({ data: { seq: ++seq, bytes } })
  const rpc = (method: string, id = 'id') =>
    send(frame(K.CTRL_RPC_REQ, { id, method, params: { capabilities: ['a'] } }))
  return { approvals, grant, ports, events, retry, post, anchor, dialog, iframe, reload, status, socket, attach, close, send, rpc }
}
it('tears down on navigation and expires the live shell', async () => {
  const x = await launch('finite')
  x.iframe.onload()
  expect(x.post).toHaveBeenCalledOnce()
  x.retry.onclick()
  x.events.hashchange!()
  x.events.pageshow!({ persisted: true })
  x.events.pagehide!()
  x.events.pageshow!({ persisted: true })
  x.events.pageshow!({ persisted: false })
  x.events.freeze!()
  x.events.resume!()
  expect(x.reload).toHaveBeenCalledOnce()
  expect(x.iframe.remove).toHaveBeenCalled()
  const y = await launch('finite')
  await vi.advanceTimersByTimeAsync(201)
  expect(y.close).toHaveBeenCalledWith(4003)
  const z = await launch()
  await vi.advanceTimersByTimeAsync(15001)
  expect(z.close).toHaveBeenCalled()
  expect(z.status.textContent).toContain('startup timed out')
  expect(z.retry.hidden).toBe(false)
})
it('rejects stale credentials, failed downloads and late frame loads', async () => {
  for (const mode of ['expired', 'disconnect', 'bad', 'access']) {
    const x = await launch(mode)
    expect(x.status.textContent).toMatch(/ended|failed|authorization/)
    expect(x.post).not.toHaveBeenCalled()
  }
  const x = await launch()
  x.iframe.onload()
  x.iframe.onload()
  expect(x.close).toHaveBeenCalled()
})
function wire(kind: Parameters<typeof encodeFrame>[0], bytes: Uint8Array) {
  const r = encodeFrame(kind, bytes)
  if (!r.ok) throw Error()
  return r.value
}
it('mirrors only workbench titles and opaque routes over a connected port', async () => {
  const x = await launch()
  const replaceState = vi.fn()
  vi.stubGlobal('history', { state: null, replaceState })
  const route = '#/bot/%40' + 'a'.repeat(64) + '%2Fbot_1/session/sess_42'
  location.hash = route
  x.iframe.onload()
  expect(x.post.mock.calls[0]![0].route).toBe(route)
  const sync = (title: unknown, hash: unknown) => x.ports[1]!.onmessage({ data: { type: 'tab', title, route: hash } })
  await sync('Early · Harbors', '#/project/ws_1')
  expect(document.title).toBe('Harbors')
  await x.rpc('hello')
  await sync('(2 待处理) Mac mini · Harbors', route)
  expect(document.title).toBe('(2 待处理) Mac mini · Harbors')
  await sync('Spoof', '#pair=secret')
  await sync('x'.repeat(201), undefined)
  await sync(null, '#/project/%2Fhome%2Fuser')
  await sync('x\u202e · Harbors', '#/plugin/tasks?token=x')
  expect(document.title).toBe('(2 待处理) Mac mini · Harbors')
  location.hash = '#pair=new'
  await sync('Harbors', route)
  expect(replaceState).not.toHaveBeenCalled()
  location.hash = ''
  await sync('(1 pending) Mac · Harbors', '#/plugin/harbor.tasks/view/abc-12')
  expect(replaceState).toHaveBeenCalledWith(null, '', '#/plugin/harbor.tasks/view/abc-12')
  x.close(4003)
  expect(document.title).toBe('Harbors')
})
it('bounds port frames, denies stale confirmations and passes single authorized writes', async () => {
  const x = await launch('memory')
  x.iframe.onload()
  await x.ports[1]!.onmessage({ data: [] })
  await x.rpc('hello')
  expect(x.status.textContent).toContain('Cache unavailable')
  await x.ports[1]!.onmessage({ data: ['foo', 'bar'] })
  const { linkKey } = x.post.mock.calls[0]![0]
  await x.ports[1]!.onmessage({ data: { linkKey: 'stale', href: 'https://example.invalid' } })
  expect(x.dialog.showModal).not.toHaveBeenCalled()
  await x.ports[1]!.onmessage({ data: { linkKey, href: 'https://example.invalid' } })
  expect(x.dialog.showModal).toHaveBeenCalledOnce()
  expect(x.anchor).toMatchObject({ href: 'https://example.invalid/', rel: 'noopener noreferrer' })
  expect(x.status.textContent).toContain('Cache unavailable')
  await x.ports[1]!.onmessage({ data: 'http://example.invalid' })
  expect(x.dialog.showModal).toHaveBeenCalledOnce()
  expect(x.status.textContent).toContain('Only HTTPS')
  await x.ports[1]!.onmessage({ data: 'https://[' })
  expect(x.status.textContent).toContain('Invalid action')
  await x.rpc('node.call')
  await x.rpc('settings.save')
  expect(x.status.textContent).toContain('Not sent')
  expect(x.socket.send).not.toHaveBeenCalled()
  await x.rpc('session.list')
  await x.send(
    wire(
      K.ATTACHMENT_REQ,
      packAttachment({ id: 'x', method: 'attachment.upload', params: { data: 'YQ==' } }, false)!
    )
  )
  await x.send(wire(K.PTY_WRITE, encodePtyWritePayload('s', new Uint8Array([1]))))
  await x.send(wire(K.PTY_FENCED_WRITE, encodePtyFencedWritePayload('s', 1, new Uint8Array([1]))))
  await x.send(wire(K.PTY_FLOW, encodePtyFlowPayload('s', 'pause')))
  expect(x.socket.send).toHaveBeenCalledTimes(5)
  x.attach.mock.calls[0]![0](new Uint8Array())
  expect(x.ports[0]!.postMessage).toHaveBeenCalledTimes(4)
  vi.stubGlobal('confirm', () => {
    x.socket.readyState = 3
    return true
  })
  await x.rpc('settings.save')
  expect(x.socket.send).toHaveBeenCalledTimes(5)
  x.attach.mock.calls[0]![0](new Uint8Array())
  expect(x.close).toHaveBeenCalled()
})
it('drops malformed, replayed, oversized, shared and reserved frames', async () => {
  for (const bytes of [
    new Uint8Array(),
    new Uint8Array(5000),
    new Uint8Array(new SharedArrayBuffer(5)),
    wire(K.CTRL_RPC_REQ, new Uint8Array([0])),
    frame(K.CTRL_RPC_REQ, { id: 'boot-1' }),
    frame(K.CTRL_RPC_RES, {})
  ]) {
    const x = await launch()
    await x.send(bytes)
    expect(x.close).toHaveBeenCalled()
    expect(x.socket.send).not.toHaveBeenCalled()
  }
  const x = await launch()
  await x.rpc('hello')
  expect(x.status.dataset).toMatchObject({ version: 'v1' })
  expect(x.status.textContent).toBe('')
  expect(document.body.dataset.state).toBe('ready')
  await x.ports[0]!.onmessage({ data: { seq: 1 } })
  expect(x.close).toHaveBeenCalled()
})
it('ignores irrelevant hashes and late watchdog callbacks, closes on lost negotiation', async () => {
  const x = await launch('watch')
  location.hash = '#other'
  x.events.hashchange!()
  expect(x.reload).not.toHaveBeenCalled()
  await x.rpc('hello')
  const timer = vi.mocked(setTimeout).mock.calls.find((call) => call[1] === 15000)!
  ;(timer[0] as () => void)()
  expect(x.close).not.toHaveBeenCalled()
  Reflect.deleteProperty(x.socket, 'negotiated')
  await x.rpc('terminal.create')
  expect(x.close).toHaveBeenCalled()
  expect(x.socket.send).not.toHaveBeenCalled()
  vi.restoreAllMocks()
})

it('continues backoff when the relay is still unreachable during authentication', async () => {
  const x = await launch('network')
  expect(x.status.textContent).toContain('Reconnecting automatically')
  await vi.advanceTimersByTimeAsync(1499)
  expect(x.reload).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(x.reload).toHaveBeenCalledOnce()
  expect(x.socket.send).not.toHaveBeenCalled()
})

it('isolates ambiguous admission until original expiry and clears a definite rejection immediately', async () => {
  const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() }
  vi.stubGlobal('sessionStorage', storage)
  const until = Date.now() + 5000
  storage.getItem.mockImplementation((key: string) => key !== 'harbor.boot.resume.v1' ? null : JSON.stringify({ entries: [{ until }, { until: 0 }] }))
  const x = await launch('admission')
  expect(x.post).not.toHaveBeenCalled()
  expect(x.status.textContent).toContain('Host or authorization unavailable')
  expect(storage.setItem).toHaveBeenCalledOnce()
  expect(storage.removeItem).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(5100)
  expect(storage.removeItem).toHaveBeenCalledOnce()
  storage.getItem.mockImplementation((key: string) => key !== 'harbor.boot.resume.v1' ? null : 'invalid')
  await launch('admission')
  expect(storage.removeItem).toHaveBeenCalledTimes(2)
  storage.getItem.mockImplementation((key: string) => key !== 'harbor.boot.resume.v1' ? null :
    JSON.stringify({ entries: [{ until: Date.now() + 5000 }] }))
  await launch('access')
  expect(storage.removeItem).toHaveBeenCalledTimes(3)
})

it('keeps a paused shell inert on resume and merges repeated manual actions', async () => {
  const x = await launch()
  x.close(1006)
  expect(x.status.textContent).toContain('Automatic reconnect paused')
  x.retry.after.mock.calls.at(-1)![0].onclick()
  expect(x.status.textContent).toContain('Reconnect paused')
  x.events.freeze!()
  x.events.resume!()
  expect(x.reload).not.toHaveBeenCalled()
  x.retry.onclick()
  x.retry.onclick()
  expect(x.reload).toHaveBeenCalledOnce()
})

it('defers initial authentication until visible', async () => {
  const x = await launch('hidden')
  expect(x.ports).toHaveLength(0)
  Object.assign(document, { hidden: false })
  x.events.visibilitychange!()
  await vi.advanceTimersByTimeAsync(0)
  expect(x.ports).toHaveLength(2)
})

it('does not let an opening timeout overwrite a confirmed revocation', async () => {
  const x = await launch('slow')
  x.close(4003)
  await vi.advanceTimersByTimeAsync(600000)
  expect(x.status.textContent).toContain('Check device authorization')
  expect(x.reload).not.toHaveBeenCalled()
  expect(x.post).not.toHaveBeenCalled()
})

it('keeps compatibility and authentication failures distinct from transient closes', async () => {
  const protocol = await launch('protocol')
  expect(protocol.status.textContent).toContain('Update host')
  const failed = await launch()
  failed.close(4006)
  expect(failed.status.textContent).toContain('Check device authorization')
  const old = await launch()
  old.close(4002)
  expect(old.status.textContent).toContain('Update host')
  const restart = await launch('restart')
  expect(restart.status.textContent).toContain('paused')
})

it('does not start an automatic authentication after the hidden document outlives its deadline', async () => {
  const values = new Map([['harbor.boot.retry', JSON.stringify([Date.now() - 1500, 1])]])
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => values.get(k), setItem: (k: string, v: string) => values.set(k, v) })
  const x = await launch('hidden')
  await vi.advanceTimersByTimeAsync(120000)
  Object.assign(document, { hidden: false })
  x.events.visibilitychange!()
  await vi.advanceTimersByTimeAsync(0)
  expect(auth).not.toHaveBeenCalled()
  expect(x.status.textContent).toContain('paused')
  x.retry.onclick()
  expect(x.reload).toHaveBeenCalledOnce()
})
it.each(['resume', 'pageshow'])('restores a frozen page via %s independently of manual retry', async event => {
  const x = await launch()
  x.events.freeze!()
  x.events[event]!({ persisted: true })
  expect(x.reload).toHaveBeenCalledOnce()
})

it('keeps original draft expiry while a hidden automatic reload times out and remains paused', async () => {
  const slot = 'harbor.boot.resume.v1'
  const now = Date.now()
  const entries = [50000, 130000].map((ms, i) => ({ key: 'harbor.draft.' + i, value: 'unsent', until: now + ms }))
  const values = new Map([
    ['harbor.boot.retry', JSON.stringify([now - 1500, 1])],
    [slot, JSON.stringify({ scope: 'previous', entries })]
  ])
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, v),
    removeItem: (k: string) => values.delete(k)
  })
  const x = await launch('hidden')
  await vi.advanceTimersByTimeAsync(120000)
  Object.assign(document, { hidden: false })
  x.events.visibilitychange!()
  await vi.advanceTimersByTimeAsync(0)
  expect(x.status.textContent).toContain('paused')
  expect(auth).not.toHaveBeenCalled()
  expect(x.post).not.toHaveBeenCalled()
  expect(JSON.parse(values.get(slot)!).entries).toEqual([entries[1]])
  await vi.advanceTimersByTimeAsync(11000)
  expect(values.has(slot)).toBe(false)
  expect(x.reload).not.toHaveBeenCalled()
})

it.each([0, 4, 5, 'expired'] as const)('shares the reload allowance across freeze and page restore (%s)', async count => {
  const key = 'harbor.boot.retry'
  const values = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => values.get(k), setItem: (k: string, v: string) => values.set(k, v),
    removeItem: (k: string) => values.delete(k)
  })
  const x = await launch()
  x.iframe.onload()
  await x.rpc('hello')
  if (count) values.set(key, JSON.stringify([Date.now(), count === 'expired' ? 3 : count]))
  await vi.advanceTimersByTimeAsync(1400)
  x.events.freeze!()
  if (count === 'expired') await vi.advanceTimersByTimeAsync(60000)
  x.events.resume!()
  x.events.pageshow!({ persisted: true })
  await vi.advanceTimersByTimeAsync(60000)
  const paused = count === 5 || count === 'expired'
  expect(x.reload).toHaveBeenCalledTimes(paused ? 0 : 1)
  if (paused) expect(x.status.textContent).toContain('paused')
  if (count === 4) expect(JSON.parse(values.get(key)!)[1]).toBe(5)
})

it.each(['missing', 'invalid'])('stops before resources or draft handoff on %s boot identity', async mode => {
  const x = await launch(mode)
  expect(x.status.textContent).toContain('Invalid host startup identity')
  expect(download).not.toHaveBeenCalled()
  expect(x.post).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(60000)
  expect(x.reload).not.toHaveBeenCalled()
  x.retry.onclick()
  x.retry.onclick()
  expect(x.reload).toHaveBeenCalledOnce()
})

it('preserves the first retry time across documents and allows the next deliberate click', async () => {
  const values = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, v),
    removeItem: (k: string) => values.delete(k)
  })
  const initial = await launch('invalid')
  initial.retry.onclick()
  expect(initial.reload).toHaveBeenCalledOnce()
  const next = await launch('invalid')
  for (const delta of [275, 375]) {
    await vi.advanceTimersByTimeAsync(delta)
    next.retry.onclick()
    expect(next.reload).not.toHaveBeenCalled()
  }
  await vi.advanceTimersByTimeAsync(450)
  next.retry.onclick()
  expect(next.reload).toHaveBeenCalledOnce()
  expect(download).not.toHaveBeenCalled()
})

it('clears an expired grant even if the startup id is malformed', async () => {
  const removeItem = vi.fn()
  vi.stubGlobal('sessionStorage', { getItem: () => null, removeItem })
  const x = await launch('expired-invalid')
  expect(removeItem).toHaveBeenCalledWith('harbor.boot.resume.v1')
  expect(download).not.toHaveBeenCalled()
  expect(x.post).not.toHaveBeenCalled()
})

it.each([
  ['transfer', 'Transfer interrupted'],
  ['integrity', 'Verification failed'],
  ['target', 'pairing code'],
  ['interrupted', 'Pairing interrupted']
])('keeps retry available after %s and never delivers unverified assets', async (mode, message) => {
  const x = await launch(mode)
  expect(document.body.dataset.state).toBe('error')
  expect(x.status.textContent).toContain(message)
  expect(x.retry.hidden).toBe(false)
  expect(x.post).not.toHaveBeenCalled()
  expect(document.body.append).not.toHaveBeenCalled()
})

it('clears transient notices without clearing a later authorization error', async () => {
  const x = await launch('memory')
  await x.rpc('hello')
  expect(x.status.textContent).toContain('Cache unavailable')
  await vi.advanceTimersByTimeAsync(6000)
  expect(x.status.textContent).toBe('')
  await x.ports[1]!.onmessage({ data: 'http://example.invalid' })
  expect(x.status.textContent).toContain('Only HTTPS')
  x.close(4003)
  await vi.advanceTimersByTimeAsync(6000)
  expect(document.body.dataset.state).toBe('error')
  expect(x.status.textContent).toContain('Check device authorization')
  expect(x.retry.hidden).toBe(false)
})

it('shows the Chinese launch stage until hello and restores the shell on disconnect', async () => {
  const x = await launch('zh')
  expect(x.status.textContent).toContain('正在打开工作台')
  expect(x.retry.hidden).toBe(true)
  await x.rpc('hello')
  expect(document.body.dataset.state).toBe('ready')
  expect(x.status.textContent).toBe('')
  x.close(4002)
  expect(x.iframe.remove).toHaveBeenCalledOnce()
  expect(x.status.textContent).toContain('主机版本不兼容')
  expect(x.retry.hidden).toBe(false)
})

it('keeps the short code on the trusted screen until pairing completes', async () => {
  auth.mockImplementationOnce((onPair: (code: string) => void) => {
    onPair('004273')
    return new Promise(() => {})
  })
  const x = await launch()
  expect(document.body.dataset.state).toBe('pair')
  expect(x.status.textContent).toContain('004273')
  expect(x.retry.hidden).toBe(true)
  expect(download).not.toHaveBeenCalled()
})

it('keeps a disconnect during channel attachment from revealing the workbench', async () => {
  const x = await launch()
  x.attach.mockImplementationOnce(() => x.close(4003))
  await x.rpc('hello')
  expect(x.iframe.remove).toHaveBeenCalledOnce()
  expect(document.body.dataset.state).toBe('error')
  expect(x.status.textContent).toContain('Check device authorization')
  expect(x.status.dataset).not.toHaveProperty('version')
})

it('ignores a late action notice after the connection closes during confirmation', async () => {
  const x = await launch()
  await x.rpc('hello')
  vi.stubGlobal('confirm', () => {
    x.close(4003)
    return false
  })
  await x.rpc('settings.save')
  expect(x.socket.send).not.toHaveBeenCalled()
  expect(x.status.textContent).toContain('Check device authorization')
  expect(document.body.dataset.state).toBe('error')
})

async function retainedShell(freeze = false) {
  const x = await launch('retain')
  x.iframe.onload()
  const hello = (index: number) => x.ports[index]!.onmessage({ data: {
    seq: 1, resumable: true, bytes: frame(K.CTRL_RPC_REQ, { id: '1', method: 'hello', params: { capabilities: ['a'] } })
  } })
  await hello(0)
  if (freeze) x.events.freeze!()
  else x.close(1006)
  expect(x.iframe.inert).toBe(true)
  expect(document.body.dataset.retained).toBe('true')
  expect(x.ports[1]!.postMessage).toHaveBeenCalledWith('offline')
  return { ...x, hello }
}

it.each(['manual', 'automatic'])('retains the sandbox across %s transport recovery with fresh ports', async mode => {
  const x = await retainedShell()
  if (mode === 'manual') {
    x.retry.onclick()
    x.retry.onclick()
  }
  await vi.advanceTimersByTimeAsync(1500)
  expect(auth).toHaveBeenCalledTimes(2)
  expect(x.iframe.inert).toBe(true)
  expect(x.ports[1]!.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'resume' }), [{}, {}])
  await x.rpc('workspace.list')
  expect(x.socket.send).not.toHaveBeenCalled()
  await x.hello(2)
  expect(x.ports[3]!.postMessage).toHaveBeenCalledWith('syncTab')
  expect(document.body.dataset.state).toBe('ready')
  expect(document.body.dataset.retained).toBeUndefined()
  expect(x.iframe.inert).toBe(false)
  expect(x.post).toHaveBeenCalledOnce()
  expect(x.reload).not.toHaveBeenCalled()
  expect(x.iframe.remove).not.toHaveBeenCalled()
  x.close(4003)
  expect(x.iframe.remove).toHaveBeenCalledOnce()
})

it('keeps the original workbench on transport failure but removes it when authorization is denied', async () => {
  const x = await retainedShell()
  auth.mockRejectedValueOnce(Error('Hub WebSocket unavailable'))
  x.retry.onclick()
  await vi.advanceTimersByTimeAsync(0)
  expect(x.iframe.remove).not.toHaveBeenCalled()
  expect(x.iframe.inert).toBe(true)
  auth.mockRejectedValueOnce(Error('access'))
  await vi.advanceTimersByTimeAsync(1500)
  expect(x.iframe.remove).toHaveBeenCalledOnce()
  expect(x.ports[1]!.postMessage).toHaveBeenCalledTimes(1)
})

it('expires an offline sandbox even when no further connection can start', async () => {
  const x = await retainedShell()
  Object.defineProperty(document, 'hidden', { value: true })
  await vi.advanceTimersByTimeAsync(60000)
  expect(x.iframe.remove).toHaveBeenCalledOnce()
  expect(document.body.dataset.retained).toBeUndefined()
})

it('never passes a changed manifest to the previously loaded sandbox', async () => {
  const x = await retainedShell()
  download.mockResolvedValueOnce({ key: 'other', files: [1, 2], version: 'v2' })
  x.retry.onclick()
  await vi.advanceTimersByTimeAsync(0)
  expect(x.iframe.remove).toHaveBeenCalledOnce()
  expect(x.ports[1]!.postMessage).toHaveBeenCalledTimes(1)
  expect(document.body.append).toHaveBeenCalledTimes(2)
})

it('resumes once on thaw and keeps the same workbench', async () => {
  const x = await retainedShell(true)
  x.events.resume!()
  x.events.pageshow!({ persisted: true })
  await vi.advanceTimersByTimeAsync(0)
  await x.hello(2)
  expect(auth).toHaveBeenCalledTimes(2)
  expect(x.reload).not.toHaveBeenCalled()
  expect(x.iframe.remove).not.toHaveBeenCalled()
  expect(x.iframe.inert).toBe(false)
})

it('requires a fresh sandbox after re-pairing even with identical assets', async () => {
  const x = await retainedShell()
  x.grant.approvedAtMs++
  x.retry.onclick()
  await vi.advanceTimersByTimeAsync(0)
  expect(x.iframe.remove).toHaveBeenCalledOnce()
  expect(download).toHaveBeenLastCalledWith('host', undefined, undefined)
  expect(x.ports[1]!.postMessage).toHaveBeenCalledTimes(1)
  expect(document.body.append).toHaveBeenCalledTimes(2)
})

it('can retry an interrupted manifest request without dropping the retained workspace', async () => {
  const x = await retainedShell()
  download.mockRejectedValueOnce(Error('transfer'))
  x.retry.onclick()
  await vi.advanceTimersByTimeAsync(0)
  expect(x.iframe.remove).not.toHaveBeenCalled()
  expect(x.iframe.inert).toBe(true)
  await vi.advanceTimersByTimeAsync(1500)
  await x.hello(4)
  expect(document.body.dataset.state).toBe('ready')
  expect(x.post).toHaveBeenCalledOnce()
})

it('does not reuse a sandbox whose grant expired during manifest verification', async () => {
  const x = await retainedShell()
  download.mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 2000))
    return { key: 'manifest', files: [] }
  })
  Object.defineProperty(document, 'hidden', { value: true, configurable: true })
  await vi.advanceTimersByTimeAsync(59000)
  Object.defineProperty(document, 'hidden', { value: false })
  x.retry.onclick()
  await vi.advanceTimersByTimeAsync(2000)
  expect(x.iframe.remove).toHaveBeenCalledOnce()
  expect(x.ports[1]!.postMessage).toHaveBeenCalledTimes(1)
})

it('removes the frozen workbench on ambiguous admission without delivering another port', async () => {
  const x = await retainedShell(true)
  auth.mockRejectedValueOnce(Error('admission'))
  x.events.resume!()
  await vi.advanceTimersByTimeAsync(0)
  expect(x.iframe.remove).toHaveBeenCalledOnce()
  expect(document.body.dataset.retained).toBeUndefined()
  expect(x.ports[1]!.postMessage).toHaveBeenCalledTimes(1)
  expect(x.status.textContent).toContain('Host or authorization unavailable')
})

it('checks both approval snapshots on the same peer and forwards only the reviewed frame', async () => {
  const x = await launch()
  x.iframe.onload()
  await x.rpc('hello')
  const nodeId = 'a'.repeat(64)
  const request = frame(K.CTRL_RPC_REQ, {
    id: 'approve', method: 'node.call', params: {
      nodeId, input: { op: 'workbench', method: 'agent.approve', params: { sessionId: 's', requestId: 'r', decision: 'allow' } }
    }
  })
  vi.mocked(confirm).mockReturnValueOnce(true)
  await x.send(request)
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining(nodeId))
  expect(x.approvals.mock.calls).toEqual([['s', nodeId], ['s', nodeId]])
  expect(x.socket.send).toHaveBeenCalledExactlyOnceWith(request)
})
