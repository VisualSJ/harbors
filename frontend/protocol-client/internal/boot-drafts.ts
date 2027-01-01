// Tab lifetime only. A re-pair of the same device must not inherit the old grant.
const slot = 'harbor.boot.resume.v1'
const lifetime = 30 * 60_000
let quarantineTimer: ReturnType<typeof setTimeout> | undefined
type Entry = { key: string; value: string; until: number }

function cancelQuarantine() {
  clearTimeout(quarantineTimer)
  quarantineTimer = undefined
}

export function forgetDrafts() {
  cancelQuarantine()
  try {
    sessionStorage.removeItem(slot)
  } catch {}
}

export function tabDrafts(host: string, device: string, approved: number, boot: string, expires: number) {
  cancelQuarantine()
  const scope = JSON.stringify([host, device, approved])
  const flags = 'harbor.taskFlags.' + host
  const layout = 'harbor.layout.' + boot
  const enabled =
    /^[0-9a-f]{64}$/.test(device) &&
    Number.isSafeInteger(approved) &&
    approved > 0 &&
    Number.isSafeInteger(expires) &&
    expires > Date.now()
  let entries: Entry[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  function valid(key: string) {
    return (
      key === flags ||
      key === 'layout' ||
      key === 'layout.navigation' ||
      (typeof key === 'string' && key.startsWith('harbor.draft.') && key.length <= 512)
    )
  }
  if (enabled) {
    try {
      const record = JSON.parse(sessionStorage.getItem(slot) || 'null')
      if (record?.scope === scope && Array.isArray(record.entries)) {
        entries = record.entries
          .slice(-10)
          .filter(
            (e: Entry) =>
              valid(e.key) &&
              typeof e.value === 'string' &&
              e.value.length <= 16384 &&
              Number.isSafeInteger(e.until) &&
              e.until <= Date.now() + lifetime &&
              e.until <= expires
          )
      }
    } catch {}
  }
  function persist() {
    clearTimeout(timer)
    entries = entries.filter((e) => e.until > Date.now())
    if (!entries.length) return forgetDrafts()
    try {
      sessionStorage.setItem(slot, JSON.stringify({ scope, entries }))
    } catch {
      forgetDrafts()
    }
    timer = setTimeout(persist, Math.max(1, Math.min(...entries.map((e) => e.until)) - Date.now()))
  }
  persist()
  return {
    initial: () =>
      entries
        .filter((e) => e.until > Date.now())
        .map((e) => [e.key.startsWith('layout') ? layout + e.key.slice(6) : e.key, e.value]),
    update(key: string, value: unknown) {
      if (!enabled || typeof key !== 'string') return
      if (key === layout || key === layout + '.navigation') key = 'layout' + key.slice(layout.length)
      else if (key !== flags && (!key.startsWith('harbor.draft.') || !valid(key))) return
      entries = entries.filter((e) => e.key !== key)
      if (typeof value === 'string' && value && value.length <= 16384)
        entries.push({ key, value, until: Math.min(expires, Date.now() + lifetime) })
      entries = entries.slice(-10)
      persist()
    },
    stop() {
      clearTimeout(timer)
    }
  }
}

// A reload loses the previous document's timers. Expire the stored entries
// without looking up identity or delivering them until tabDrafts takes over.
export function quarantineDrafts() {
  cancelQuarantine()
  try {
    const raw = sessionStorage.getItem(slot)
    if (!raw) return
    const record = JSON.parse(raw)
    const now = Date.now()
    const originalCount = record.entries.length
    record.entries = record.entries.filter(({ until }: Entry) =>
      Number.isSafeInteger(until) && until > now && until <= now + lifetime
    )
    if (!record.entries.length) return forgetDrafts()
    if (record.entries.length !== originalCount) sessionStorage.setItem(slot, JSON.stringify(record))
    quarantineTimer = setTimeout(quarantineDrafts, Math.min(...record.entries.map((e: Entry) => e.until)) - now)
  } catch {
    forgetDrafts()
  }
}
