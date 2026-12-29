import { validWorkbenchBootId } from './host.js'
import { foreground, onWake } from './retry.js'
import { manualRetryGate, review, reloadDeadline, recover, resetRecovery, offer } from './boot-controls.js'
import { bridgePolicy } from './bridge-policy.js'
import { forgetDrafts, quarantineDrafts, tabDrafts } from './boot-drafts.js'
import {
  FRAME_KIND as K,
  FrameDecoder,
  decodePtyFencedWritePayload,
  decodePtyFlowPayload,
  decodePtyWritePayload,
  resourceHost,
  unpackAttachment
} from '@harbor/contracts'
import { authenticate, frame, session } from './boot-channel.js'
import { download } from './boot-cache.js'

const status = document.querySelector('output')!
const retry = document.querySelector('button')!
let cancelRecovery: ReturnType<typeof recover>
let navigating = false
function pause() {
  status.textContent = '暂时无法连接主机，已暂停自动重连 · Cannot reach host. Automatic reconnect paused.'
  const later = document.createElement('button')
  later.textContent = '稍后 / Later'
  later.onclick = () => {
    later.remove()
    status.textContent = '自动重连已暂停 · Reconnect paused'
  }
  document.body.append(later)
}
function reload(manual = false) {
  if (navigating) return
  navigating = true
  cancelRecovery?.()
  if (manual) resetRecovery()
  location.reload()
}
const acceptRetry = manualRetryGate()
retry.onclick = () => {
  if (!navigating && acceptRetry()) reload(true)
}
window.addEventListener('hashchange', () => {
  if (location.hash.includes('pair=')) reload(true)
})

// Only this fixed loader is interpolated into srcdoc. Assets cross the port as bytes.
declare const BOOT_LOADER: string

const errors: Record<string, string> = {
  target: '请使用这台主机的配对码 · Scan this host’s pairing code',
  identity: '无法验证主机启动标识，请重试或更新主机 · Invalid host startup identity. Retry or update the host.',
  legacy: '请升级主机或使用原有局域网入口 · Update host or use LAN',
  integrity: '资源验证失败，已阻止启动 · Verification failed',
  access: '请核对主机授权 · Check device authorization',
  interrupted: '配对已中断，请重新扫码申请 · Pairing interrupted. Scan a new code to apply again.',
  admission: '暂时无法确认主机或授权 · Host or authorization unavailable',
  offline: '主机离线 · Host offline',
  transfer: '工作台下载中断 · Transfer interrupted'
}

// Even hidden, offline or paused tabs must keep the original draft deadlines.
quarantineDrafts()
const retryDeadline = reloadDeadline()
async function start() {
  if (Date.now() >= retryDeadline) throw Error('Retry deadline')
  const { id, socket } = await authenticate(status, retryDeadline)
  let child: HTMLIFrameElement | undefined
  const { port1, port2 } = new MessageChannel()
  let ended = false
  let suspended = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  const storage = new MessageChannel()
  let drafts: ReturnType<typeof tabDrafts> | undefined
  let deadline = Infinity
  let stable: ReturnType<typeof setTimeout> | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  const channel = session(socket, (code) => {
    clearTimeout(expiry)
    document.querySelector('dialog')?.close()
    storage.port1.close()
    if (Date.now() >= deadline) code = 4003
    if (code === 4003) {
      drafts?.stop()
      forgetDrafts()
    }
    ended = true
    clearTimeout(stable)
    clearTimeout(timeout)
    port1.close()
    child?.remove()
    retry.hidden = false
    status.textContent = code === 4003 || code === 4006 ? errors.access!
      : code === 4002 ? errors.legacy! : '会话已结束 · Session ended'
    cancelRecovery = recover(code, pause, reload)
  })
  const suspend = () => {
    if (!ended) suspended = true
    channel.close()
  }
  window.addEventListener('pagehide', suspend, { once: true })
  document.addEventListener('freeze', suspend, { once: true })
  const resume = () => {
    if (!suspended) return
    suspended = false
    cancelRecovery = recover(1006, pause, reload, true)
  }
  document.addEventListener('resume', resume, { once: true })
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) resume()
  })
  const active = () => !ended && socket.readyState === 1 && Date.now() < deadline
  try {
    const { approvedAtMs, expiresAtMs, ...hello } = await channel.hello()
    deadline = expiresAtMs ?? Infinity
    if (!active()) return channel.close()
    if (!validWorkbenchBootId(hello.bootId)) throw Error('identity')
    function checkDeadline() {
      if (Date.now() >= deadline) return channel.close(4003)
      if (!ended && Number.isFinite(deadline))
        expiry = setTimeout(checkDeadline, Math.min(deadline - Date.now(), 2147483647))
    }
    checkDeadline()
    drafts = tabDrafts(id, hello.deviceId, approvedAtMs, hello.bootId, deadline)
    storage.port1.onmessage = ({ data }) => {
      if (!active() || !connected) return
      if (Array.isArray(data)) drafts?.update(data[0], data[1])
      else
        try {
          if (offer(data, active) === 'blocked-link') {
            status.textContent = '无法打开链接，仅支持不含账号密码且不超过 2048 字符的 HTTPS 地址 · Only HTTPS links without credentials, up to 2048 characters, are supported.'
          }
        } catch {
          status.textContent = '无效操作 / Invalid action'
        }
    }
    status.textContent = '正在验证工作台 · Verifying workbench'
    const assets = await download(id, channel.resource)
    if (!active()) return channel.close()
    const iframe = (child = document.createElement('iframe'))
    iframe.title = 'Harbors'
    iframe.sandbox.add('allow-scripts')
    iframe.referrerPolicy = 'no-referrer'
    const nonce = crypto.randomUUID()
    iframe.srcdoc = `<!doctype html><html data-theme="dark"><head>
      <meta http-equiv="Content-Security-Policy" content="default-src 'none';worker-src 'none';media-src blob:;script-src 'nonce-${nonce}' blob:;style-src 'unsafe-inline';img-src data: blob:;font-src data:;base-uri 'none';form-action 'none'">
      <meta name="harbor-access" content="hub"></head><body><div id="root"></div>
      <script nonce="${nonce}">${BOOT_LOADER}</script></body></html>`
    let loaded = false
    let connected = false
    let sequence = 0
    timeout = setTimeout(() => {
      if (!connected) channel.close()
    }, 15000)
    iframe.onload = () => {
      if (loaded || !active()) return channel.close()
      loaded = true
      iframe.contentWindow!.postMessage(
        { files: assets.files, negotiated: socket.negotiated, initial: drafts?.initial() },
        '*',
        [port2, storage.port2]
      )
    }
    port1.onmessage = async ({ data }) => {
      try {
        if (!active() || data?.seq !== ++sequence || !(data.bytes instanceof Uint8Array))
          return channel.close()
        if (data.bytes.length > (socket.negotiated?.maxFrameBytes ?? 0)) return channel.close()
        const bytes = data.bytes as Uint8Array
        if (!(bytes.buffer instanceof ArrayBuffer)) return channel.close()
        const frames = new FrameDecoder().push(bytes)
        if (!frames.ok || frames.value.length !== 1 || frames.value[0]!.payload.length + 5 !== bytes.length)
          return channel.close()
        const f = frames.value[0]!
        if (f.kind === K.CTRL_RPC_REQ || f.kind === K.ATTACHMENT_REQ) {
          const req =
            f.kind === K.CTRL_RPC_REQ
              ? JSON.parse(new TextDecoder().decode(f.payload))
              : unpackAttachment(f.payload, false, true)
          if (String(req.id).startsWith('boot-')) return channel.close()
          if (!connected && req.method === 'hello' && f.kind === K.CTRL_RPC_REQ) {
            connected = true
            clearTimeout(timeout)
            const result = {
              ...hello,
              capabilities: hello.capabilities.filter((c) => req.params.capabilities.includes(c))
            }
            port1.postMessage(frame(K.CTRL_RPC_RES, { id: req.id, result }))
            channel.attach((bytes) => (active() ? port1.postMessage(bytes) : channel.close()))
            status.textContent =
              'Harbors · ' + assets.version + (assets.saved ? '' : ' · 缓存不可用 / Cache unavailable')
            stable = setTimeout(resetRecovery, 3000)
            status.dataset.bytes = String(assets.transferred)
            return
          }
          const method = req.method
          const decision = bridgePolicy(method, req.params)
          if (
            !connected ||
            decision === 'deny' ||
            (decision === 'confirm' && !(await review(method, req.params, channel.approvals, active)))
          ) {
            if (decision === 'confirm') status.textContent = '操作未发送 · Not sent'
            port1.postMessage(
              frame(K.CTRL_RPC_RES, {
                id: req.id,
                error: { code: 'UNAUTHORIZED', message: '操作未发送 · Not sent' }
              })
            )
            return
          }
        } else {
          const pty =
            f.kind === K.PTY_FLOW
              ? decodePtyFlowPayload(f.payload)
              : f.kind === K.PTY_WRITE
                ? decodePtyWritePayload(f.payload)
                : f.kind === K.PTY_FENCED_WRITE
                  ? decodePtyFencedWritePayload(f.payload)
                  : undefined
          if (!connected || !pty?.ok || resourceHost(pty.value.sessionId.trim())) return channel.close()
        }
        if (!active()) return channel.close()
        socket.send(bytes)
      } catch {
        channel.close()
      }
    }
    document.body.append(iframe)
  } catch (error) {
    // An earlier close owns the outcome, even if hello times out later.
    if (ended) return
    channel.close()
    throw error
  }
}
function launch() {
  void start().catch((error) => {
    const reason = error?.message
    if (reason === 'access') forgetDrafts()
    retry.hidden = false
    if (reason === 'Retry deadline') return pause()
    const incompatible = error?.name === 'HubCompatFailureError' || /^Hub connection closed \(4002\)/.test(reason)
    status.textContent = incompatible ? errors.legacy! : errors[reason] ?? '连接失败 · Connection failed'
    if (!incompatible && (['admission', 'offline', 'Hub WebSocket unavailable', 'Hub connection timed out'].includes(reason) ||
        /^Hub connection closed \((1006|1012|1013)\)/.test(reason))) {
      cancelRecovery = recover(1006, pause, reload)
    }
  })
}
if (foreground()) launch()
else {
  const stop = onWake(() => {
    stop()
    launch()
  })
}
