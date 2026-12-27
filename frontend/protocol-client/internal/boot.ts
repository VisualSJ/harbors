import { FRAME_KIND as K, FrameDecoder, RPC_POLICIES, unpackAttachment } from '@harbor/contracts'
import { authenticate, frame, session } from './boot-channel.js'
import { download } from './boot-cache.js'

const status = document.querySelector('output')!
const retry = document.querySelector('button')!
retry.onclick = () => location.reload()
window.addEventListener('hashchange', () => {
  if (location.hash.includes('pair=')) location.reload()
})

// Only this fixed loader is interpolated into srcdoc. Assets cross the port as bytes.
function loader() {
  window.addEventListener(
    'message',
    async (event) => {
      if (event.source !== parent || event.ports.length !== 1) return
      const port = event.ports[0]!
      try {
        for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport']) {
          Object.defineProperty(window, name, { value: undefined })
        }
        for (const name of ['localStorage', 'sessionStorage']) {
          const values = new Map<string, string>()
          Object.defineProperty(window, name, {
            value: {
              getItem: (k: string) => values.get(k) ?? null,
              setItem: (k: string, v: string) => values.set(k, String(v)),
              removeItem: (k: string) => values.delete(k),
              clear: () => values.clear(),
              key: (i: number) => Array.from(values.keys())[i] ?? null,
              get length() {
                return values.size
              }
            }
          })
        }
        Object.defineProperty(window, '__harborSession', { value: { port, negotiated: event.data.negotiated } })
        const style = document.createElement('style')
        style.textContent = new TextDecoder().decode(event.data.files[1])
        document.head.append(style)
        const url = URL.createObjectURL(new Blob([event.data.files[0]], { type: 'text/javascript' }))
        try {
          await import(url)
        } finally {
          URL.revokeObjectURL(url)
        }
      } catch {
        port.postMessage('failed')
      }
    },
    { once: true }
  )
}

const errors: Record<string, string> = {
  target: '请使用这台主机的配对码 · Scan this host’s pairing code',
  legacy: '请升级主机或使用原有局域网入口 · Update host or use LAN',
  integrity: '资源验证失败，已阻止启动 · Verification failed',
  access: '请核对主机授权 · Check device authorization',
  offline: '主机离线 · Host offline',
  transfer: '工作台下载中断 · Transfer interrupted'
}

async function start() {
  const { id, socket } = await authenticate(status)
  let child: HTMLIFrameElement | undefined
  const { port1, port2 } = new MessageChannel()
  let ended = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  const channel = session(socket, () => {
    ended = true
    clearTimeout(timeout)
    port1.close()
    child?.remove()
    retry.hidden = false
    status.textContent = '会话已结束 · Session ended'
  })
  window.addEventListener('pagehide', channel.close, { once: true })
  try {
    const hello = await channel.hello()
    status.textContent = '正在验证工作台 · Verifying workbench'
    const assets = await download(id, channel.resource)
    if (ended) return
    const iframe = (child = document.createElement('iframe'))
    iframe.title = 'Harbors'
    iframe.sandbox.add('allow-scripts')
    iframe.referrerPolicy = 'no-referrer'
    const nonce = crypto.randomUUID()
    iframe.srcdoc = `<!doctype html><html data-theme="dark"><head>
      <meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'nonce-${nonce}' blob:;style-src 'unsafe-inline';img-src data: blob:;font-src data:;base-uri 'none';form-action 'none'">
      <meta name="harbor-access" content="hub"></head><body><div id="root"></div>
      <script nonce="${nonce}">(${loader.toString()})()</script></body></html>`
    let loaded = false
    let connected = false
    let sequence = 0
    timeout = setTimeout(() => {
      if (!connected) channel.close()
    }, 15000)
    iframe.onload = () => {
      if (loaded || ended) return channel.close()
      loaded = true
      iframe.contentWindow!.postMessage({ files: assets.files, negotiated: socket.negotiated }, '*', [port2])
    }
    port1.onmessage = ({ data }) => {
      try {
        if (ended || data?.seq !== ++sequence || !(data.bytes instanceof Uint8Array)) return channel.close()
        const bytes = data.bytes as Uint8Array
        if (bytes.length > (socket.negotiated?.maxFrameBytes ?? 0)) return channel.close()
        const frames = new FrameDecoder().push(bytes)
        if (!frames.ok || frames.value.length !== 1 || frames.value[0]!.payload.length + 5 !== bytes.length)
          return channel.close()
        const f = frames.value[0]!
        if (f.kind === K.CTRL_RPC_REQ || f.kind === K.ATTACHMENT_REQ) {
          const req =
            f.kind === K.CTRL_RPC_REQ
              ? JSON.parse(new TextDecoder().decode(f.payload))
              : unpackAttachment(f.payload, false, true)
          if (!connected && req.method === 'hello' && f.kind === K.CTRL_RPC_REQ) {
            connected = true
            clearTimeout(timeout)
            const result = {
              ...hello,
              capabilities: hello.capabilities.filter((c) => req.params.capabilities.includes(c))
            }
            port1.postMessage(frame(K.CTRL_RPC_RES, { id: req.id, result }))
            channel.attach((bytes) => port1.postMessage(bytes))
            status.textContent =
              'Harbors · ' + assets.version + (assets.saved ? '' : ' · 缓存不可用 / Cache unavailable')
            status.dataset.bytes = String(assets.transferred)
            return
          }
          const method = req.method
          const disableDirect =
            method === 'hub.manage' && req.params?.action === 'setDirect' && req.params.enabled === false
          if (
            !connected ||
            typeof method !== 'string' ||
            (!Object.hasOwn(RPC_POLICIES, method) &&
              method !== 'attachment.upload' &&
              method !== 'attachment.read') ||
            [
              'hello',
              'node.call',
              'node.manage',
              'daemon.shutdown',
              'daemon.autostart',
              'daemon.plugins'
            ].includes(method) ||
            (method === 'hub.manage' && !disableDirect) ||
            (['agent.approve', 'settings.save'].includes(method) &&
              !confirm('允许此主机操作？ Allow ' + method + '?'))
          ) {
            port1.postMessage(
              frame(K.CTRL_RPC_RES, { id: req.id, error: { code: 'UNAUTHORIZED', message: 'Use host controls' } })
            )
            return
          }
        } else if (
          !connected ||
          !(f.kind === K.PTY_FLOW || f.kind === K.PTY_WRITE || f.kind === K.PTY_FENCED_WRITE)
        )
          return channel.close()
        socket.send(bytes)
      } catch {
        channel.close()
      }
    }
    document.body.append(iframe)
  } catch (error) {
    channel.close()
    throw error
  }
}
void start().catch((error) => {
  retry.hidden = false
  status.textContent = errors[error?.message] ?? '连接失败 · Connection failed'
})
