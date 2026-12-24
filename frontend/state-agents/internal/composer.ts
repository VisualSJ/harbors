import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RPC_METHOD, type SessionQueue } from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'

function storageScope() {
  let scope = 'local'
  try {
    scope = new URL(client.getConnectionSnapshot().wsUrl).origin
  } catch {}
  return scope
}

// Remote IDs already include the node ID. Never include credentials in storage keys.
function draftKey(id: string) {
  return 'harbor.draft.' + storageScope() + '.' + id
}

function prefillKey(id: string) {
  return 'harbor.prefill.' + storageScope() + '.' + id
}

interface StoredPrefill {
  readonly prompt?: string
  readonly consumed?: boolean
}

function readStoredPrefill(pKey: string): StoredPrefill | null {
  if (!pKey) return null
  try {
    const raw = localStorage.getItem(pKey)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      return {
        ...(typeof parsed.prompt === 'string' && parsed.prompt ? { prompt: parsed.prompt } : {}),
        ...(parsed.consumed === true ? { consumed: true } : {})
      }
    }
  } catch {}
  return null
}

function writeStoredPrefill(pKey: string, value: StoredPrefill | null) {
  if (!pKey) return
  try {
    if (!value || (!value.prompt && !value.consumed)) {
      localStorage.removeItem(pKey)
    } else {
      localStorage.setItem(pKey, JSON.stringify(value))
    }
  } catch {}
}

interface MountedDraftController {
  readonly getEffectiveText: () => string
  readonly clearAfterSend: (original: string) => void
  readonly clearMatchingLegacyDraft: (candidates: readonly string[]) => void
  readonly syncPrefill: () => void
}

const pending = new Map<string, () => void>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const controllers = new Map<string, Set<MountedDraftController>>()
const inFlightDrafts = new Map<string, string>()

function cancelPendingSave(dKey: string) {
  const timer = timers.get(dKey)
  if (timer !== undefined) {
    clearTimeout(timer)
    timers.delete(dKey)
  }
  pending.delete(dKey)
}

function notifyControllers(dKey: string, fn: (ctrl: MountedDraftController) => void) {
  const set = controllers.get(dKey)
  if (!set) return
  for (const ctrl of set) fn(ctrl)
}

export function setSessionTaskPrefill(id: string, value: string | null) {
  if (!id) return
  const dKey = draftKey(id)
  const pKey = prefillKey(id)
  const existing = readStoredPrefill(pKey)
  if (value === null) {
    if (existing?.consumed) {
      writeStoredPrefill(pKey, { consumed: true })
    } else {
      writeStoredPrefill(pKey, null)
    }
    notifyControllers(dKey, (ctrl) => ctrl.syncPrefill())
    return
  }
  const clean = value.trim()
  if (!clean) return
  if (existing?.consumed) {
    // Already consumed on this session: never revive, and scrub any matching legacy draft.
    scrubLegacyMatchingDraft(dKey, [clean, existing.prompt ?? ''])
    writeStoredPrefill(pKey, { consumed: true })
    notifyControllers(dKey, (ctrl) => {
      ctrl.clearMatchingLegacyDraft([clean, existing.prompt ?? ''])
      ctrl.syncPrefill()
    })
    return
  }
  writeStoredPrefill(pKey, { prompt: clean })
  notifyControllers(dKey, (ctrl) => ctrl.syncPrefill())
}

function scrubLegacyMatchingDraft(dKey: string, rawCandidates: readonly string[]) {
  const candidates = rawCandidates.map((c) => c.trim()).filter(Boolean)
  if (!dKey || candidates.length === 0) return
  pending.get(dKey)?.()
  try {
    const stored = localStorage.getItem(dKey)
    if (stored !== null && candidates.includes(stored.trim())) {
      cancelPendingSave(dKey)
      localStorage.removeItem(dKey)
    }
  } catch {}
}

export function consumeSessionTaskPrefill(id: string, candidatePrompt?: string) {
  if (!id) return
  const dKey = draftKey(id)
  const pKey = prefillKey(id)
  const existing = readStoredPrefill(pKey)
  const candidates = [existing?.prompt ?? '', candidatePrompt ?? ''].filter((s) => s.trim().length > 0)
  writeStoredPrefill(pKey, { consumed: true })
  if (candidates.length > 0) {
    scrubLegacyMatchingDraft(dKey, candidates)
  }
  notifyControllers(dKey, (ctrl) => {
    if (candidates.length > 0) ctrl.clearMatchingLegacyDraft(candidates)
    ctrl.syncPrefill()
  })
}

export function beginDraftSend(id: string, rawText: string) {
  if (!id) return
  inFlightDrafts.set(id, rawText)
}

export function cancelDraftSend(id: string) {
  if (!id) return
  inFlightDrafts.delete(id)
}

export function acknowledgeSentDraft(id: string, fallbackContent: string) {
  if (!id) return
  const submitted = inFlightDrafts.get(id) ?? fallbackContent
  inFlightDrafts.delete(id)
  const dKey = draftKey(id)
  consumeSessionTaskPrefill(id, submitted)
  const active = controllers.get(dKey)
  if (active && active.size > 0) {
    for (const ctrl of active) {
      ctrl.clearAfterSend(submitted)
    }
    return
  }
  // Component already unmounted while sendTurn was in flight: flush any pending debounce and clear matching draft.
  pending.get(dKey)?.()
  try {
    const stored = localStorage.getItem(dKey)
    if (stored !== null && (stored === submitted || stored.trim() === submitted.trim())) {
      cancelPendingSave(dKey)
      localStorage.removeItem(dKey)
    }
  } catch {}
}

export function seedTextDraft(id: string, value: string) {
  setSessionTaskPrefill(id, value)
}

export function removeTextDraft(id: string) {
  if (!id) return
  inFlightDrafts.delete(id)
  const dKey = draftKey(id)
  const pKey = prefillKey(id)
  cancelPendingSave(dKey)
  try {
    localStorage.removeItem(dKey)
    localStorage.removeItem(pKey)
  } catch {}
}

export interface UseTextDraftOptions {
  readonly allowTaskPrefill?: boolean
  readonly invalidateTaskPrefill?: boolean
}

export function useTextDraft(id: string | null, visible: boolean, options?: UseTextDraftOptions) {
  const [dKey] = useState(() => (id ? draftKey(id) : ''))
  const [pKey] = useState(() => (id ? prefillKey(id) : ''))
  const [prefill, setPrefill] = useState<StoredPrefill | null>(() => readStoredPrefill(pKey))
  const [manualText, setManualText] = useState<string | null>(() => {
    if (!dKey) return null
    try {
      const raw = localStorage.getItem(dKey)
      if (!raw) return null
      const initialPrefill = readStoredPrefill(pKey)
      if (
        (initialPrefill?.consumed || options?.invalidateTaskPrefill) &&
        initialPrefill?.prompt &&
        raw.trim() === initialPrefill.prompt.trim()
      ) {
        localStorage.removeItem(dKey)
        return null
      }
      return raw
    } catch {
      return null
    }
  })

  const showingPrefill =
    manualText === null &&
    Boolean(options?.allowTaskPrefill) &&
    !options?.invalidateTaskPrefill &&
    Boolean(prefill?.prompt) &&
    !prefill?.consumed
  const text = showingPrefill ? prefill!.prompt! : (manualText ?? '')

  const manualRef = useRef(manualText)
  manualRef.current = manualText
  const prefillRef = useRef(prefill)
  prefillRef.current = prefill
  const effectiveRef = useRef(text)
  effectiveRef.current = text

  function persistManualDraft(value: string | null, immediate = false) {
    manualRef.current = value
    setManualText(value)
    if (!dKey) return
    cancelPendingSave(dKey)
    const save = () => {
      if (pending.get(dKey) !== save) return
      pending.delete(dKey)
      timers.delete(dKey)
      try {
        if (value) localStorage.setItem(dKey, value)
        else localStorage.removeItem(dKey)
      } catch {
        /* The in-memory draft still works in restricted browsers. */
      }
    }
    pending.set(dKey, save)
    if (value && !immediate) {
      timers.set(dKey, setTimeout(save, 300))
    } else {
      save()
    }
  }

  useLayoutEffect(() => {
    if (!dKey) return
    const ctrl: MountedDraftController = {
      getEffectiveText: () => effectiveRef.current,
      clearAfterSend: (original: string) => {
        const cur = effectiveRef.current
        if (cur !== original && cur.trim() !== original.trim()) return
        persistManualDraft(null, true)
        setPrefill(readStoredPrefill(pKey))
      },
      clearMatchingLegacyDraft: (rawCandidates: readonly string[]) => {
        const curManual = manualRef.current
        if (!curManual) return
        const candidates = rawCandidates.map((c) => c.trim()).filter(Boolean)
        if (candidates.includes(curManual.trim())) {
          persistManualDraft(null, true)
        }
      },
      syncPrefill: () => {
        setPrefill(readStoredPrefill(pKey))
      }
    }
    const set = controllers.get(dKey) ?? new Set<MountedDraftController>()
    set.add(ctrl)
    controllers.set(dKey, set)

    const flush = () => pending.get(dKey)?.()
    if (!visible) flush()
    window.addEventListener('pagehide', flush)
    return () => {
      set.delete(ctrl)
      if (set.size === 0) controllers.delete(dKey)
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [dKey, pKey, visible])

  useLayoutEffect(() => {
    if (id && options?.invalidateTaskPrefill) {
      consumeSessionTaskPrefill(id)
    }
  }, [id, options?.invalidateTaskPrefill])

  function change(value: string) {
    effectiveRef.current = value
    if (!value) {
      if (id && prefillRef.current?.prompt && !prefillRef.current.consumed) {
        consumeSessionTaskPrefill(id)
      }
      persistManualDraft(null, true)
      return
    }
    persistManualDraft(value, false)
  }

  function sent(original: string) {
    if (id) {
      acknowledgeSentDraft(id, original)
    }
  }

  return { text, change, sent }
}

type Snapshot = SessionQueue & { turn: number }
export function useSessionQueue(sessionId: string | null, visible: boolean, running: boolean) {
  const [queue, setQueue] = useState<Snapshot>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [connState, setConnState] = useState(() => client.getConnectionSnapshot().state)
  const writing = useRef(false)
  const generation = useRef(0)
  useLayoutEffect(() => {
    writing.current = false
    setQueue(undefined)
    setBusy(false)
    setError('')
    return () => { generation.current++ }
  }, [sessionId])
  useEffect(() => client.onConnectionState((snap) => setConnState(snap.state)), [])
  function apply(value: Snapshot) {
    setQueue(prev => prev && prev.version > value.version ? prev : value)
  }
  useEffect(() => {
    if (!visible || !sessionId || connState !== 'connected') return
    let disposed = false
    let fetching = false
    const owner = generation.current
    async function refresh() {
      if (fetching || writing.current || client.getConnectionSnapshot().state !== 'connected') return
      fetching = true
      const result = await client.call<Snapshot>(RPC_METHOD.AGENT_QUEUE, { sessionId, action: 'list' })
      fetching = false
      if (!disposed && generation.current === owner && result.ok) apply(result.value)
    }
    void refresh()
    const timer = setInterval(refresh, 2000)
    return () => { disposed = true; clearInterval(timer) }
  }, [sessionId, visible, running, connState])
  async function update(action: string, params: Record<string, unknown> = {}) {
    if (!sessionId || !queue || writing.current) return false
    const owner = generation.current
    writing.current = true
    setBusy(true)
    setError('')
    try {
      const result = await client.call<Snapshot>(RPC_METHOD.AGENT_QUEUE, {
        sessionId, action, version: queue.version, turn: queue.turn, ...params
      })
      if (generation.current !== owner) return false
      if (!result.ok) { setError(result.error.message); return false }
      apply(result.value)
      return true
    } finally {
      if (generation.current === owner) {
        writing.current = false
        setBusy(false)
      }
    }
  }
  return { queue, update, busy, error, dismiss: () => setError('') }
}
