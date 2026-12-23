import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RPC_METHOD, type SessionQueue } from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

// Remote IDs already include the node ID. Never include credentials in storage keys.
function draftKey(id: string) {
  let scope = 'local'
  try { scope = new URL(client.getConnectionSnapshot().wsUrl).origin } catch {}
  return 'harbor.draft.' + scope + '.' + id
}

const pending = new Map<string, () => void>()
export function seedTextDraft(id: string, value: string) {
  const clean = value.trim()
  if (!id || !clean) return
  const key = draftKey(id)
  pending.delete(key)
  try { localStorage.setItem(key, clean) } catch {}
}

export function removeTextDraft(id: string) {
  const key = draftKey(id)
  pending.delete(key)
  try { localStorage.removeItem(key) } catch {}
}

export function useTextDraft(id: string | null, visible: boolean) {
  const [key] = useState(() => id ? draftKey(id) : '')
  const [text, setText] = useState(() => {
    try { return key && localStorage.getItem(key) || '' } catch { return '' }
  })
  const current = useRef(text)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const mounted = useRef(true)
  useLayoutEffect(() => {
    mounted.current = true
    const flush = () => pending.get(key)?.()
    if (!visible) flush()
    window.addEventListener('pagehide', flush)
    return () => {
      mounted.current = false
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [key, visible])

  function change(value: string) {
    current.current = value
    setText(value)
    if (!key) return
    clearTimeout(timer.current)
    const save = () => {
      if (pending.get(key) !== save) return
      pending.delete(key)
      try {
        if (value) localStorage.setItem(key, value)
        else localStorage.removeItem(key)
      } catch { /* The in-memory draft still works in restricted browsers. */ }
    }
    pending.set(key, save)
    if (value) timer.current = setTimeout(save, 300)
    else save()
  }
  function sent(original: string) {
    if (current.current !== original) return
    if (mounted.current) change('')
    else if (!pending.has(key)) {
      try { if (localStorage.getItem(key) === original) localStorage.removeItem(key) } catch {}
    }
  }
  return { text, change, sent }
}

type Snapshot = SessionQueue & { turn: number }
export function useSessionQueue(sessionId: string | null, visible: boolean, running: boolean) {
  const [queue, setQueue] = useState<Snapshot>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const writing = useRef(false)
  function apply(value: Snapshot) {
    setQueue(prev => prev && prev.version > value.version ? prev : value)
  }
  useEffect(() => {
    if (!visible || !sessionId) return
    let disposed = false
    let fetching = false
    async function refresh() {
      if (fetching || writing.current) return
      fetching = true
      const result = await client.call<Snapshot>(RPC_METHOD.AGENT_QUEUE, { sessionId, action: 'list' })
      fetching = false
      if (!disposed && result.ok) apply(result.value)
    }
    void refresh()
    const timer = setInterval(refresh, 2000)
    return () => { disposed = true; clearInterval(timer) }
  }, [sessionId, visible, running])
  async function update(action: string, params: Record<string, unknown> = {}) {
    if (!sessionId || !queue || writing.current) return false
    writing.current = true
    setBusy(true)
    setError('')
    try {
      const result = await client.call<Snapshot>(RPC_METHOD.AGENT_QUEUE, {
        sessionId, action, version: queue.version, turn: queue.turn, ...params
      })
      if (!result.ok) { setError(result.error.message); return false }
      apply(result.value)
      return true
    } finally {
      writing.current = false
      setBusy(false)
    }
  }
  return { queue, update, busy, error, dismiss: () => setError('') }
}
