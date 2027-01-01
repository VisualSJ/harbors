import { RECONNECT_TRIGGER_COOLDOWN_MS, RetryBudget, foreground, onWake } from './retry.js'
import { WORKBENCH_SAVE_LIMIT, type AgentHistoryPage } from '@harbor/contracts'

export async function review(
  method: string,
  p: { sessionId: string; requestId: string; decision: string },
  snapshot: (id: string) => Promise<unknown>,
  active: () => boolean,
  peerId?: string
) {
  const prefix = location.host + '\n' + (peerId ? 'Peer: ' + peerId + '\n' : '') + method + '\n'
  if (method !== 'agent.approve') {
    const fields = JSON.stringify(p)
    const names = [
      'defaultSafetyMode',
      'modelAgent',
      'effort',
      'model',
      'agent',
      'speed',
      'safetyMode',
      'nativeLaunchMode',
      'permissions',
      'sandboxMode',
      'configId',
      'selection',
      'value',
      'approvalPolicy',
      'codexNetwork'
    ].filter((k) => fields.includes('"' + k + '":'))
    return confirm(
      prefix +
        '修改配置 / Change configuration: ' +
        names.join(', ') +
        '\n可能改变运行权限 · May change execution rights. Values hidden.'
    )
  }
  const { sessionId, requestId, decision } = p
  if (
    !['allow', 'deny'].includes(decision) ||
    ![sessionId, requestId].every((v) => typeof v === 'string' && /^[\w.:/-]{1,256}$/.test(v))
  )
    return false
  async function current() {
    const page = (await snapshot(sessionId)) as AgentHistoryPage
    if (page.sessionId !== sessionId) throw Error('session')
    const item = page.pendingApprovals?.find(
      (e) =>
        e.sessionId === sessionId && e.event.type === 'approval.requested' && e.event.requestId === requestId
    )
    if (!item || item.event.type !== 'approval.requested') throw Error('expired')
    return {
      key: JSON.stringify(item),
      summary: [item.event.action, item.event.title]
        .join(' · ')
        .replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .slice(0, 180)
    }
  }
  try {
    const first = await current()
    if (
      !active() ||
      !confirm(
        prefix +
          (decision === 'allow' ? '允许 ALLOW' : '拒绝 DENY') +
          '\nSession: ' +
          sessionId +
          '\nRequest: ' +
          requestId +
          '\n' +
          first.summary
      )
    )
      return false
    return (await current()).key === first.key
  } catch {
    return false
  }
}

// Only the next document in this host tab needs the preceding click.
export function manualRetryGate() {
  const key = 'harbor.boot.manual'
  let previous = NaN
  try {
    const raw = sessionStorage.getItem(key)
    if (raw) sessionStorage.removeItem(key)
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    if (raw && navigation?.type !== 'navigate' && !location.hash.includes('pair=')) previous = Number(raw)
  } catch { /* Manual recovery must remain available without storage. */ }
  return () => {
    const now = Date.now()
    const elapsed = now - previous
    if (Number.isSafeInteger(previous) && elapsed >= 0 && elapsed < RECONNECT_TRIGGER_COOLDOWN_MS) return false
    try { sessionStorage.setItem(key, String(now)) } catch {}
    return true
  }
}

const retryKey = 'harbor.boot.retry'

export function resetRecovery() {
  try { sessionStorage.removeItem(retryKey) } catch {}
}

// Freeze/resume may reload an unstable document again. Keep its absolute
// deadline until a fresh visit, an explicit retry, or a stable connection.
export function reloadDeadline(inPlace = false) {
  try {
    const raw = sessionStorage.getItem(retryKey)
    if (!raw) return Infinity
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    if (!inPlace && (navigation?.type === 'navigate' || location.hash.includes('pair='))) {
      resetRecovery()
      return Infinity
    }
    const [since] = JSON.parse(raw)
    if (!Number.isSafeInteger(since) || since > Date.now()) return 0
    return since + 60_000
  } catch {
    // First visits can lack storage. recover() requires verified persistence.
    return Infinity
  }
}

export function retryableClose(code?: number) {
  return [1006, 1012, 1013, 4005].includes(Number(code))
}

export function recover(code: number | undefined, pause: () => void = () => {}, reload = () => location.reload(), thaw = false) {
  if (!retryableClose(code)) return
  let budget: RetryBudget
  try {
    if (thaw && !globalThis.sessionStorage) return reload()
    const raw = sessionStorage.getItem(retryKey)
    if (thaw && !raw) return reload()
    const [since, count] = raw ? JSON.parse(raw) : [Date.now(), 0]
    if (!Number.isSafeInteger(since) || since < 0 || since > Date.now() ||
        !Number.isSafeInteger(count) || count < 0) throw Error('retry')
    budget = new RetryBudget(since, count)
  } catch { pause(); return }
  const remaining = budget.remaining()
  if (!remaining) { pause(); return }
  let done = false
  const cancel = () => {
    done = true
    clearTimeout(timer)
    unlisten()
  }
  const retry = () => {
    if (done) return
    if (!foreground() && budget.remaining()) {
      timer = setTimeout(retry, budget.remaining())
      return
    }
    cancel()
    if (!budget.take()) return pause()
    const next = JSON.stringify([budget.since, budget.attempts])
    try {
      sessionStorage.setItem(retryKey, next)
      if (sessionStorage.getItem(retryKey) !== next) throw Error('storage')
    } catch { return pause() }
    reload()
  }
  const unlisten = onWake(retry)
  let timer = setTimeout(retry, Math.min(remaining, 1500 * 2 ** budget.attempts))
  if (thaw) retry()
  return cancel
}

function offerLink(raw: string, active: () => boolean, origins?: Set<string>) {
  if (!/^https?:\/\//i.test(raw) || raw.length > 2048) return 'blocked-link'
  const url = new URL(raw)
  const secure = url.protocol === 'https:'
  if (url.username || url.password || (!secure && !origins)) return 'blocked-link'
  if (secure && origins?.has(url.origin) && navigator.userActivation?.isActive) {
    try {
      window.open(url.href, '_blank', 'noopener,noreferrer')
      // WebKit can retain activation after success. Do not prompt a second time.
      return
    } catch {
      // A restricted browser may only allow the explicit link below.
    }
  }
  const zh = navigator.language.startsWith('zh')
  const dialog = document.createElement('dialog')
  dialog.className = 'link-review'
  dialog.setAttribute('aria-labelledby', 'link-title')
  const title = document.createElement('h2')
  title.id = 'link-title'
  title.textContent = secure ? (zh ? '打开外部网站？' : 'Open external site?')
    : (zh ? '此入口仅支持打开 HTTPS 链接' : 'Only HTTPS links can be opened here')
  const domain = document.createElement('strong')
  domain.textContent = url.host
  domain.dir = 'ltr'
  const address = document.createElement('div')
  address.className = 'link-address'
  address.dir = 'ltr'
  address.tabIndex = 0
  address.textContent = url.href
  dialog.append(title, domain, address)

  const remember = document.createElement('input')
  if (secure && origins) {
    const label = document.createElement('label')
    remember.type = 'checkbox'
    label.append(remember, zh ? '本次连接内，直接打开此网站的链接' :
      'Open links to this site directly until disconnected')
    dialog.append(label)
  }
  const actions = document.createElement('div')
  actions.className = 'link-actions'
  const cancel = document.createElement('button')
  cancel.textContent = zh ? '取消' : 'Cancel'
  cancel.onclick = () => dialog.close()
  const copy = document.createElement('button')
  copy.textContent = zh ? '复制链接' : 'Copy link'
  copy.setAttribute('aria-live', 'polite')
  copy.onclick = async () => {
    if (!active()) return
    try {
      await navigator.clipboard.writeText(url.href)
      copy.textContent = zh ? '已复制' : 'Copied'
    } catch {
      if (!active() || !dialog.open) return
      address.focus()
      window.getSelection()?.selectAllChildren(address)
      copy.textContent = zh ? '请手动复制' : 'Copy manually'
    }
  }
  actions.append(cancel, copy)
  if (secure) {
    const open = document.createElement('a')
    open.href = url.href
    open.target = '_blank'
    open.rel = 'noopener noreferrer'
    open.textContent = zh ? '打开网站' : 'Open site'
    open.onclick = e => {
      if (!active()) e.preventDefault()
      else if (remember.checked) origins?.add(url.origin)
      dialog.close()
    }
    actions.append(open)
  }
  dialog.append(actions)
  dialog.onclose = () => dialog.remove()
  document.body.append(dialog)
  dialog.showModal()
}

export function offer(data: unknown, active: () => boolean, origins?: Set<string>) {
  if (document.querySelector('dialog')) return
  if (typeof data === 'string') {
    if (!active()) return
    return offerLink(data, active, origins)
  }
  const dialog = document.createElement('dialog')
  const action = document.createElement('a')
  const cancel = document.createElement('button')
  cancel.textContent = navigator.language.startsWith('zh') ? '关闭' : 'Close'
  cancel.onclick = () => dialog.close()
  if (
    data &&
    typeof data === 'object' &&
    'blob' in data &&
    data.blob instanceof Blob &&
    data.blob.size <= WORKBENCH_SAVE_LIMIT
  ) {
    const name = String((data as { name?: string }).name)
      .replace(/[^\w. -]/g, '_')
      .slice(0, 100)
    action.download = /\.(txt|pdf|png|jpe?g|webp|mp3|mp4|wav|ogg)$/i.test(name) ? name : name + '.bin'
    action.href = URL.createObjectURL(data.blob.slice(0, data.blob.size, 'application/octet-stream'))
    action.textContent = '保存文件 / Save: ' + action.download + ' (' + data.blob.size + ' bytes)'
  } else return
  action.onclick = (e) => {
    if (!active()) e.preventDefault()
    dialog.close()
  }
  dialog.onclose = () => {
    setTimeout(() => URL.revokeObjectURL(action.href), 1000)
    dialog.remove()
  }
  dialog.append(action, cancel)
  document.body.append(dialog)
  dialog.showModal()
}
