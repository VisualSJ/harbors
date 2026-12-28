import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RPC_METHOD, randomUuid, type SessionQueueSnapshot } from '@harbor/contracts'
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
  readonly clearVisibleForOptimisticSend: (original: string) => void
  readonly clearAfterSend: (original: string) => void
  readonly clearMatchingLegacyDraft: (candidates: readonly string[]) => void
  readonly appendRestoredText: (restoredText: string) => void
  readonly syncPrefill: () => void
}

const pending = new Map<string, () => void>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const controllers = new Map<string, Set<MountedDraftController>>()
const inFlightDrafts = new Map<string, string>()
const optimisticallyCleared = new Set<string>()
const queueListeners = new Set<(sessionId: string, snapshot: SessionQueueSnapshot) => void>()

export function subscribeQueueSnapshots(
  listener: (sessionId: string, snapshot: SessionQueueSnapshot) => void
): () => void {
  queueListeners.add(listener)
  return () => {
    queueListeners.delete(listener)
  }
}

export function publishQueueSnapshotToListeners(
  sessionId: string,
  snapshot: SessionQueueSnapshot
): void {
  for (const listener of queueListeners) {
    listener(sessionId, snapshot)
  }
}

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

export function mergeRestoredDraftText(existing: string, restoredText: string): string {
  const cleanRestored = restoredText
  if (!cleanRestored) return existing
  if (!existing.trim()) return cleanRestored
  if (existing.trim() === cleanRestored.trim()) return existing
  return existing.endsWith('\n') ? `${existing}${cleanRestored}` : `${existing}\n\n${cleanRestored}`
}

export function appendSessionDraftText(id: string, restoredText: string): void {
  if (!id || !restoredText) return
  inFlightDrafts.delete(id)
  optimisticallyCleared.delete(id)
  const dKey = draftKey(id)
  const active = controllers.get(dKey)
  if (active && active.size > 0) {
    for (const ctrl of active) {
      ctrl.appendRestoredText(restoredText)
    }
    return
  }
  pending.get(dKey)?.()
  cancelPendingSave(dKey)
  try {
    const stored = localStorage.getItem(dKey) ?? ''
    const merged = mergeRestoredDraftText(stored, restoredText)
    if (merged) localStorage.setItem(dKey, merged)
  } catch {}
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

export function beginDraftSend(id: string, rawText: string, clearVisibleNow = false) {
  if (!id) return
  inFlightDrafts.set(id, rawText)
  if (clearVisibleNow) {
    const dKey = draftKey(id)
    // Flush rawText to localStorage as crash/unmount write-ahead backup until RPC ACK,
    // while clearing the mounted visible composer immediately at 0ms!
    pending.get(dKey)?.()
    cancelPendingSave(dKey)
    if (rawText) {
      try {
        localStorage.setItem(dKey, rawText)
      } catch {}
    }
    optimisticallyCleared.add(id)
    notifyControllers(dKey, (ctrl) => ctrl.clearVisibleForOptimisticSend(rawText))
  }
}

export function cancelDraftSend(id: string) {
  if (!id) return
  inFlightDrafts.delete(id)
  optimisticallyCleared.delete(id)
}

export function acknowledgeSentDraft(id: string, fallbackContent: string) {
  if (!id) return
  const submitted = inFlightDrafts.get(id) ?? fallbackContent
  inFlightDrafts.delete(id)
  optimisticallyCleared.delete(id)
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

export function removeTextDraft(id: string) {
  if (!id) return
  inFlightDrafts.delete(id)
  optimisticallyCleared.delete(id)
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
    if (id && optimisticallyCleared.has(id)) return ''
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
    if (value && !immediate && !(typeof window !== 'undefined' && window.__harborSession)) {
      timers.set(dKey, setTimeout(save, 300))
    } else {
      save()
    }
  }

  useLayoutEffect(() => {
    if (!dKey) return
    const ctrl: MountedDraftController = {
      getEffectiveText: () => effectiveRef.current,
      clearVisibleForOptimisticSend: () => {
        manualRef.current = ''
        effectiveRef.current = ''
        setManualText('')
      },
      clearAfterSend: (original: string) => {
        const cur = effectiveRef.current
        if (cur !== '' && cur !== original && cur.trim() !== original.trim()) {
          // User already started typing their next draft while original was in flight — keep new draft!
          setPrefill(readStoredPrefill(pKey))
          return
        }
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
      appendRestoredText: (restoredText: string) => {
        const next = mergeRestoredDraftText(effectiveRef.current, restoredText)
        effectiveRef.current = next
        persistManualDraft(next || null, true)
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
    if (id && options?.invalidateTaskPrefill && prefillRef.current?.prompt) {
      consumeSessionTaskPrefill(id)
    }
  }, [id, options?.invalidateTaskPrefill])

  function change(value: string) {
    if (id) optimisticallyCleared.delete(id)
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

export function useSessionQueue(sessionId: string | null, visible: boolean, _running: boolean) {
  const [queue, setQueue] = useState<SessionQueueSnapshot>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [connState, setConnState] = useState(() => client.getConnectionSnapshot().state)
  const writing = useRef(false)
  const generation = useRef(0)
  const queueRef = useRef<SessionQueueSnapshot | undefined>(undefined)

  useLayoutEffect(() => {
    writing.current = false
    queueRef.current = undefined
    setQueue(undefined)
    setBusy(false)
    setError('')
    return () => {
      generation.current++
    }
  }, [sessionId])

  useEffect(() => client.onConnectionState((snap) => setConnState(snap.state)), [])

  function apply(value: SessionQueueSnapshot, publish = true) {
    const prev = queueRef.current
    if (prev && prev.version > value.version) return
    queueRef.current = value
    setQueue(value)
    if (publish && sessionId) {
      publishQueueSnapshotToListeners(sessionId, value)
    }
  }

  useEffect(() => {
    if (!sessionId) return
    const unsubStore = subscribeQueueSnapshots((sid, snap) => {
      if (sid === sessionId) apply(snap, false)
    })
    const unsubServer =
      typeof client.onServerEvent === 'function'
        ? client.onServerEvent((event) => {
            if (event.kind === 'queue' && event.payload.sessionId === sessionId) {
              apply(event.payload.queue, false)
            }
          })
        : undefined
    return () => {
      unsubStore()
      unsubServer?.()
    }
  }, [sessionId])

  useEffect(() => {
    if (!visible || !sessionId || connState !== 'connected') return
    let disposed = false
    const owner = generation.current
    void (async () => {
      if (writing.current || client.getConnectionSnapshot().state !== 'connected') return
      const result = await client.call<SessionQueueSnapshot>(RPC_METHOD.AGENT_QUEUE, {
        sessionId,
        action: 'list'
      })
      if (!disposed && generation.current === owner && result.ok) {
        apply(result.value)
      }
    })()
    return () => {
      disposed = true
    }
  }, [sessionId, visible, connState])

  async function update(action: string, params: Record<string, unknown> = {}) {
    if (!sessionId) return false
    const currentQueue = queueRef.current
    const isAdd = action === 'add' || action === 'submit'
    if (!isAdd && (!currentQueue || writing.current)) return false
    const owner = generation.current
    if (!isAdd) {
      writing.current = true
      setBusy(true)
    }
    setError('')
    try {
      const payload: Record<string, unknown> = {
        sessionId,
        action,
        version: currentQueue?.version ?? 0,
        ...(currentQueue?.turn !== undefined ? { turn: currentQueue.turn } : {}),
        ...(isAdd && params.clientMessageId === undefined ? { clientMessageId: randomUuid() } : {}),
        ...params
      }
      const result = await client.call<SessionQueueSnapshot>(RPC_METHOD.AGENT_QUEUE, payload)
      if (generation.current !== owner) return false
      if (!result.ok) {
        setError(result.error.message)
        return false
      }
      apply(result.value)
      return true
    } finally {
      if (!isAdd && generation.current === owner) {
        writing.current = false
        setBusy(false)
      }
    }
  }

  return {
    queue,
    update,
    applySnapshot: (snap: SessionQueueSnapshot) => apply(snap),
    busy,
    error,
    dismiss: () => setError('')
  }
}
