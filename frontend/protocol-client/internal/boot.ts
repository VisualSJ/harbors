import { validWorkbenchBootId } from './host.js'
import { foreground, onWake } from './retry.js'
import { manualRetryGate, review, reloadDeadline, recover, resetRecovery, retryableClose, offer } from './boot-controls.js'
import { bridgePolicy, peerRequest } from './bridge-policy.js'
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

// Only mirror opaque workbench IDs. Never forward invitation hashes or paths.
const idPattern = '(?:%40[a-f0-9]{64}%2F)?[a-zA-Z0-9_.:-]{1,190}'
const routePattern = new RegExp('^#/(?:(?:bot|project)/' + idPattern + '(?:/session/' + idPattern +
  ')?|plugin/[a-zA-Z0-9_.-]{1,128}(?:/view/[a-zA-Z0-9_-]{1,128})?)$')
function tabRoute(value: unknown) {
  return typeof value === 'string' && routePattern.test(value) ? value : ''
}

const status = document.querySelector('output')!
const retry = document.querySelector('button')!
const zh = navigator.language.startsWith('zh')
const l = (cn: string, en: string) => zh ? cn : en
document.documentElement.lang = zh ? 'zh' : 'en'
retry.textContent = l('重新连接', 'Retry')
let noticeTimer: ReturnType<typeof setTimeout> | undefined

function show(state: 'loading' | 'pair' | 'error' | 'ready', message: string) {
  clearTimeout(noticeTimer)
  if (state !== 'ready') document.title = 'Harbors'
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
let retrying = false
let later: HTMLButtonElement | undefined
type Retained = {
  iframe: HTMLIFrameElement
  control: MessagePort
  identity: string
  manifest: string
  expiry?: ReturnType<typeof setTimeout>
}
let retained: Retained | undefined
function discard() {
  clearTimeout(retained?.expiry)
  retained?.control.close()
  retained?.iframe.remove()
  retained = undefined
  delete document.body.dataset.retained
}
function retryConnection(manual = false) {
  if (!retained || location.hash.includes('pair=')) return reload(manual)
  retrying = true
  cancelRecovery?.()
  if (manual) resetRecovery()
  later?.remove()
  show('loading', l('正在重新连接主机…', 'Reconnecting to host…'))
  launch()
}
function pause() {
  show('error', l('自动重连已暂停\n请检查网络和主机状态后重试。', 'Automatic reconnect paused.\nCheck the network and host, then retry.'))
  later?.remove()
  later = document.createElement('button')
  later.textContent = l('稍后', 'Later')
  later.onclick = () => {
    later?.remove()
    show('error', l('自动重连已暂停', 'Reconnect paused'))
  }
  retry.after(later)
}
function scheduleRecovery(code: number | undefined) {
  cancelRecovery = recover(code, pause, retryConnection)
  if (cancelRecovery) status.textContent += l('\n正在尝试自动重连…', '\nReconnecting automatically…')
}
function reload(manual: boolean) {
  if (navigating) return
  navigating = true
  cancelRecovery?.()
  if (manual) resetRecovery()
  location.reload()
}
const acceptRetry = manualRetryGate()
retry.onclick = () => {
  if (!navigating && !retrying && acceptRetry()) retryConnection(true)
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
async function start() {
  const retryDeadline = reloadDeadline(!!retained)
  if (Date.now() >= retryDeadline) throw Error('Retry deadline')
  const { id, socket } = await authenticate(code => {
    discard()
    show('pair', l('请在主机上核对配对码', 'Verify this code on the host') + '\n' + code)
  }, retryDeadline)
  show('loading', l('正在验证主机…', 'Verifying host…'))
  let child: HTMLIFrameElement | undefined
  let connected = false
  let resumable = false
  let identity = ''
  let manifest = ''
  const { port1, port2 } = new MessageChannel()
  let ended = false
  let suspended = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  const storage = new MessageChannel()
  // A transport handoff reuses the iframe but never the previous connection's grants.
  const linkKey = crypto.randomUUID()
  const origins = new Set<string>()
  let drafts: ReturnType<typeof tabDrafts> | undefined
  let deadline = Infinity
  let stable: ReturnType<typeof setTimeout> | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  let startupError: string | undefined
  const channel = session(socket, (code) => {
    clearTimeout(expiry)
    document.querySelector('dialog')?.close()
    window.removeEventListener('pagehide', suspend)
    document.removeEventListener('freeze', suspend)
    if (!suspended) stopResume()
    storage.port1.onmessage = null
    drafts?.stop()
    if (Date.now() >= deadline) code = 4003
    if (code === 4003) forgetDrafts()
    else quarantineDrafts()
    ended = true
    clearTimeout(stable)
    clearTimeout(timeout)
    port1.close()
    retrying = false
    const transient = retryableClose(code)
    if (transient && resumable && child) {
      child.inert = true
      document.body.dataset.retained = 'true'
      storage.port1.postMessage('offline')
      const saved: Retained = { iframe: child, control: storage.port1, identity, manifest }
      retained = saved
      // Even with no network, an expired grant must stop displaying the old workspace.
      const expire = () => {
        if (Date.now() < deadline) {
          saved.expiry = setTimeout(expire, Math.min(deadline - Date.now(), 2147483647))
          return
        }
        discard()
        later?.remove()
        forgetDrafts()
        cancelRecovery?.()
        show('error', errors.access!)
      }
      expire()
    } else {
      storage.port1.close()
      child?.remove()
      if (!transient) discard()
    }
    show('error', code === 4003 || code === 4006 ? errors.access!
      : code === 4002 ? errors.legacy! : startupError ??
        (retained ? l('与主机的连接已断开', 'Disconnected from host') :
        l('会话已结束\n请重新连接主机。', 'Session ended.\nReconnect to the host.')))
    if (!suspended) scheduleRecovery(code)
  })
  const suspend = () => {
    if (!ended) suspended = true
    channel.close(resumable ? 1006 : undefined)
  }
  window.addEventListener('pagehide', suspend, { once: true })
  document.addEventListener('freeze', suspend, { once: true })
  const resume = () => {
    if (!suspended) return
    suspended = false
    stopResume()
    cancelRecovery = recover(1006, pause, retryConnection, true)
  }
  const pageshow = (e: PageTransitionEvent) => { if (e.persisted) resume() }
  const stopResume = () => {
    document.removeEventListener('resume', resume)
    window.removeEventListener('pageshow', pageshow)
  }
  document.addEventListener('resume', resume, { once: true })
  window.addEventListener('pageshow', pageshow)
  const active = () => !ended && socket.readyState === 1 && Date.now() < deadline
  try {
    const { approvedAtMs, expiresAtMs, ...hello } = await channel.hello()
    deadline = expiresAtMs ?? Infinity
    if (!active()) return channel.close()
    if (!validWorkbenchBootId(hello.bootId)) throw Error('identity')
    identity = JSON.stringify([id, hello.deviceId, approvedAtMs, hello.bootId])
    if (retained && retained.identity !== identity) discard()
    function checkDeadline() {
      if (Date.now() >= deadline) return channel.close(4003)
      if (!ended && Number.isFinite(deadline))
        expiry = setTimeout(checkDeadline, Math.min(deadline - Date.now(), 2147483647))
    }
    checkDeadline()
    drafts = tabDrafts(id, hello.deviceId, approvedAtMs, hello.bootId, deadline)
    storage.port1.onmessage = ({ data }) => {
      if (!active() || !connected) return
      if (data?.type === 'tab') {
        const { title } = data
        if (typeof title === 'string' && title.length <= 200 &&
          /^(?:\(\d{1,9} (?:pending|待处理)\) )?(?:[^\p{Cc}\p{Cf}]+ · )?Harbors$/u.test(title)) {
          document.title = title
        }
        const route = tabRoute(data.route)
        // The frame owns the history stack, including overlays. Avoid duplicate back steps.
        if (route && route !== location.hash && !location.hash.includes('pair=')) {
          history.replaceState(history.state, '', route)
        }
        return
      }
      if (Array.isArray(data)) drafts?.update(data[0], data[1])
      else
        try {
          const clicked = data?.linkKey === linkKey && typeof data.href === 'string'
          if (offer(clicked ? data.href : data, active, clicked ? origins : undefined) === 'blocked-link') {
            notify(l('仅支持不含账号密码且不超过 2048 字符的 HTTPS 地址。', 'Only HTTPS links without credentials, up to 2048 characters, are supported.'))
          }
        } catch {
          notify(l('无效操作', 'Invalid action'))
        }
    }
    show('loading', l('正在验证工作台…', 'Verifying workbench…'))
    const assets = await download(id, channel.resource, retained?.manifest)
    if (!active()) return channel.close()
    manifest = assets.key
    if (retained && retained.manifest !== manifest) discard()
    const previous = retained
    // The grant could expire while fetching the manifest for a retained frame.
    if (!previous && assets.files.length === 0) return channel.close(4003)
    const iframe = previous?.iframe ?? document.createElement('iframe')
    child = iframe
    if (!previous) {
      show('loading', l('正在打开工作台…', 'Opening workbench…'))
      iframe.title = 'Harbors'
      iframe.sandbox.add('allow-scripts')
      iframe.referrerPolicy = 'no-referrer'
      const nonce = crypto.randomUUID()
      iframe.srcdoc = `<!doctype html><html data-theme="dark"><head>
        <meta http-equiv="Content-Security-Policy" content="default-src 'none';worker-src 'none';media-src blob:;script-src 'nonce-${nonce}' blob:;style-src 'unsafe-inline';img-src data: blob:;font-src data:;base-uri 'none';form-action 'none'">
        <meta name="harbor-access" content="hub"></head><body><div id="root"></div>
        <script nonce="${nonce}">${BOOT_LOADER}</script></body></html>`
    }
    let loaded = !!previous
    resumable = !!previous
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
        { nodeId: id, linkKey, route: tabRoute(location.hash), files: assets.files, negotiated: socket.negotiated, initial: drafts?.initial() },
        '*',
        [port2, storage.port2]
      )
    }
    port1.onmessage = async ({ data }) => {
      if (ended) return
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
            resumable = data.resumable === true && !!manifest && Number.isSafeInteger(approvedAtMs) && approvedAtMs > 0 && Number.isSafeInteger(deadline)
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
            retrying = false
            iframe.inert = false
            delete document.body.dataset.retained
            show('ready', '')
            // A retained frame can have an unchanged title. Request it after HELLO opens the port.
            if (previous) storage.port1.postMessage('syncTab')
            if (!assets.saved) notify(l('缓存不可用，本次仅在内存中运行。', 'Cache unavailable. Running in memory only.'))
            stable = setTimeout(resetRecovery, 3000)
            status.dataset.bytes = String(assets.transferred)
            return
          }
          const method = req.method
          const decision = bridgePolicy(method, req.params, id)
          const peer = method === 'node.call' ? peerRequest(req.params, id) : undefined
          if (
            !connected ||
            decision === 'deny' ||
            (decision === 'confirm' && !(await review(peer?.method ?? method, peer?.params ?? req.params,
              sessionId => channel.approvals(sessionId, peer?.nodeId), active, peer?.nodeId)))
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
    if (previous) {
      clearTimeout(previous.expiry)
      retained = undefined
      previous.control.postMessage({ type: 'resume', linkKey, negotiated: socket.negotiated }, [port2, storage.port2])
      previous.control.close()
    } else {
      document.body.append(iframe)
    }
  } catch (error) {
    // An earlier close owns the outcome, even if hello times out later.
    if (ended) return
    if (retained && error instanceof Error && ['offline', 'transfer'].includes(error.message)) {
      channel.close(1006)
      return
    }
    channel.close()
    throw error
  }
}
function launch() {
  void start().catch((error) => {
    retrying = false
    const reason = error?.message
    // A frozen tab can miss revocation. Ambiguous admission must hide the old
    // sandbox, but only confirmed denial may erase the quarantined draft.
    if (['access', 'admission', 'target', 'interrupted'].includes(reason)) discard()
    if (reason === 'access') forgetDrafts()
    if (reason === 'Retry deadline') return pause()
    const incompatible = error?.name === 'HubCompatFailureError' || /^Hub connection closed \(4002\)/.test(reason)
    if (incompatible) discard()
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
