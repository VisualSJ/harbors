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
const zh = navigator.language.startsWith('zh')
const l = (cn: string, en: string) => zh ? cn : en
document.documentElement.lang = zh ? 'zh' : 'en'
retry.textContent = l('重新连接', 'Retry')
let noticeTimer: ReturnType<typeof setTimeout> | undefined

function show(state: 'loading' | 'pair' | 'error' | 'ready', message: string) {
  clearTimeout(noticeTimer)
  document.body.dataset.state = state
  retry.hidden = state !== 'error'
  if (status.textContent !== message) status.textContent = message
}

// Notices never resize the workbench or replace a subsequent disconnect screen.
function notify(message: string) {
  if (document.body.dataset.state !== 'ready') return
  show('ready', message)
  noticeTimer = setTimeout(() => { status.textContent = '' }, 5500)
}

show('loading', l('正在连接主机…', 'Connecting to host…'))
let cancelRecovery: ReturnType<typeof recover>
let navigating = false
function pause() {
  show('error', l('自动重连已暂停\n请检查网络和主机状态后重试。', 'Automatic reconnect paused.\nCheck the network and host, then retry.'))
  const later = document.createElement('button')
  later.textContent = l('稍后', 'Later')
  later.onclick = () => {
    later.remove()
    show('error', l('自动重连已暂停', 'Reconnect paused'))
  }
  retry.after(later)
}
function scheduleRecovery(code: number | undefined) {
  cancelRecovery = recover(code, pause, reload)
  if (cancelRecovery) status.textContent += l('\n正在尝试自动重连…', '\nReconnecting automatically…')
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
  target: l('主机地址与配对码不匹配\n请扫描当前主机上的配对码。', 'Scan this host’s pairing code.'),
  identity: l('无法验证主机启动标识\n请重试或更新主机上的 Harbors。', 'Invalid host startup identity.\nRetry or update the host.'),
  legacy: l('主机版本不兼容\n请升级主机或使用原有局域网入口。', 'Update host or use LAN.'),
  integrity: l('资源验证失败，已阻止启动\n请检查主机上的安装包后重试。', 'Verification failed.\nCheck the host installation before retrying.'),
  access: l('无法获得访问授权\n请在主机上核对设备授权，必要时重新扫码。', 'Check device authorization on the host.\nScan a new code if needed.'),
  interrupted: l('配对已中断\n请在主机上重新扫码申请。', 'Pairing interrupted.\nScan a new code to apply again.'),
  admission: l('暂时无法确认主机或授权\n请检查网络和主机状态。', 'Host or authorization unavailable.\nCheck the network and host.'),
  offline: l('主机离线\n请确认主机已联网且 Harbors 正在运行。', 'Host offline.\nCheck that Harbors is running and online.'),
  transfer: l('工作台下载中断\n请检查网络后重试。', 'Transfer interrupted.\nCheck the network and retry.'),
  timeout: l('工作台启动超时\n请重新连接主机。', 'Workbench startup timed out.\nReconnect to the host.')
}

// Even hidden, offline or paused tabs must keep the original draft deadlines.
quarantineDrafts()
const retryDeadline = reloadDeadline()
async function start() {
  if (Date.now() >= retryDeadline) throw Error('Retry deadline')
  const { id, socket } = await authenticate(code => {
    show('pair', l('请在主机上核对配对码', 'Verify this code on the host') + '\n' + code)
  }, retryDeadline)
  show('loading', l('正在验证主机…', 'Verifying host…'))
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
  let startupError: string | undefined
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
    show('error', code === 4003 || code === 4006 ? errors.access!
      : code === 4002 ? errors.legacy! : startupError ??
        l('会话已结束\n请重新连接主机。', 'Session ended.\nReconnect to the host.'))
    scheduleRecovery(code)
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
            notify(l('仅支持不含账号密码且不超过 2048 字符的 HTTPS 地址。', 'Only HTTPS links without credentials, up to 2048 characters, are supported.'))
          }
        } catch {
          notify(l('无效操作', 'Invalid action'))
        }
    }
    show('loading', l('正在验证工作台…', 'Verifying workbench…'))
    const assets = await download(id, channel.resource)
    if (!active()) return channel.close()
    show('loading', l('正在打开工作台…', 'Opening workbench…'))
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
      if (!connected) {
        startupError = errors.timeout
        channel.close()
      }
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
            if (!active()) return
            status.dataset.version = assets.version
            show('ready', '')
            if (!assets.saved) notify(l('缓存不可用，本次仅在内存中运行。', 'Cache unavailable. Running in memory only.'))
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
            if (decision === 'confirm') notify(l('操作未发送', 'Not sent'))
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
    if (reason === 'Retry deadline') return pause()
    const incompatible = error?.name === 'HubCompatFailureError' || /^Hub connection closed \(4002\)/.test(reason)
    show('error', incompatible ? errors.legacy! : errors[reason] ?? l('连接失败\n请检查网络后重试。', 'Connection failed.\nCheck your network and retry.'))
    if (!incompatible && (['admission', 'offline', 'Hub WebSocket unavailable', 'Hub connection timed out'].includes(reason) ||
        /^Hub connection closed \((1006|1012|1013)\)/.test(reason))) {
      scheduleRecovery(1006)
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
