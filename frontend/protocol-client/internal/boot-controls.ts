import { RECONNECT_TRIGGER_COOLDOWN_MS, RetryBudget, foreground, onWake } from './retry.js'
import { WORKBENCH_SAVE_LIMIT, type AgentHistoryPage } from '@harbor/contracts'

export async function review(
  method: string,
  p: { sessionId: string; requestId: string; decision: string },
  snapshot: (id: string) => Promise<unknown>,
  active: () => boolean
) {
  const prefix = location.host + '\n' + method + '\n'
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

export function offer(data: unknown, active: () => boolean) {
  if (document.querySelector('dialog')) return
  const dialog = document.createElement('dialog')
  const action = document.createElement('a')
  const cancel = document.createElement('button')
  cancel.textContent = '关闭 / Close'
  cancel.onclick = () => dialog.close()
  if (typeof data === 'string') {
    if (!/^https:\/\//i.test(data) || data.length > 2048) return 'blocked-link'
    const url = new URL(data)
    if (url.username || url.password) return 'blocked-link'
    action.href = url.href
    action.rel = 'noopener noreferrer'
    action.target = '_blank'
    action.textContent = '打开外部链接 / Open external link: ' + url.href
  } else if (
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
    if (action.download) setTimeout(() => URL.revokeObjectURL(action.href), 1000)
    dialog.remove()
  }
  dialog.append(action, cancel)
  document.body.append(dialog)
  dialog.showModal()
}
