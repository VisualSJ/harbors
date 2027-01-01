import { useCallback, useEffect, useRef, useState } from 'react'
import type { BotRecord, SessionRecord } from '@harbor/contracts'
import type {
  OpenSessionOutcome,
  OpenSessionUnavailableReason,
  PageNavigationOpenOptions,
  PageSelection
} from '../../plugin-api/index.js'
import { useTerminalsStore } from '../../state-terminals/index.js'
import type { Resource } from '../../workbench/index.js'
import { delegationOrigin } from './app-shell-helpers.js'

export const PENDING_SESSION_TIMEOUT_MS = 10_000

const BOT_INTERNAL_WORKSPACE_ID = '__harbor_bots__'

export interface PendingSessionOpen {
  readonly preferWorkspace?: boolean
  readonly sessionId: string
  readonly mode: 'workspace' | 'page'
  readonly pageTarget?: PageSelection
  readonly replace?: boolean
  readonly onSettled?: (outcome: OpenSessionOutcome) => void
  readonly expiresAtMs: number
}

export interface RequestOpenSessionOptions {
  readonly preferWorkspace?: boolean
  readonly mode: 'workspace' | 'page'
  readonly pageTarget?: PageSelection
  readonly replace?: boolean
  readonly waitIfPending?: boolean
  readonly onSettled?: (outcome: OpenSessionOutcome) => void
  readonly timeoutMs?: number
}

export interface UseSessionNavigationParams {
  readonly connectionKey: string
  readonly waiting: boolean
  readonly resources: readonly Resource[]
  readonly sessionsById: ReadonlyMap<string, SessionRecord>
  readonly botsBySession: ReadonlyMap<string, BotRecord>
  readonly activeBotId: string | null
  readonly localNodeId: string | undefined
  readonly sessionCatalogState?: (id: string) => 'loading' | 'failed' | 'ready'
  readonly isHostOffline: (id?: string | null) => boolean
  readonly openWorkbenchSession: (sessionId: string) => OpenSessionOutcome
  readonly pageHistoryOpen: (
    target: PageSelection,
    openSession: (id: string) => OpenSessionOutcome,
    replace?: boolean
  ) => OpenSessionOutcome
  readonly onMarkPushNavigation: () => void
  readonly onSetActivePageNull: () => void
  readonly onSetActiveBot: (botId: string | null) => void
  readonly onSetActiveWorkspace: (workspaceId: string) => void
  readonly onInspectSession: (sessionId: string) => void
  readonly onSessionOpenedInWorkspace?: (fromPending: boolean) => void
  readonly onPageNavigated?: (replace?: boolean) => void
  readonly timeoutMs?: number
}

function missingReason(params: UseSessionNavigationParams, id: string): OpenSessionUnavailableReason {
  if (params.isHostOffline(id)) return 'offline'
  const state = params.sessionCatalogState?.(id)
  if (state === 'failed') return 'catalog_failed'
  return state === 'loading' ? 'host_not_ready' : 'not_found'
}

export function useSessionNavigation(params: UseSessionNavigationParams) {
  const [pendingOpen, setPendingOpen] = useState<PendingSessionOpen | null>(null)
  const pendingRef = useRef<PendingSessionOpen | null>(pendingOpen)
  pendingRef.current = pendingOpen

  const stateRef = useRef(params)
  stateRef.current = params

  const setPending = useCallback((next: PendingSessionOpen | null) => {
    pendingRef.current = next
    setPendingOpen(next)
  }, [])

  const resolveSessionRecord = useCallback((sessionId: string): SessionRecord | undefined => {
    const live = useTerminalsStore.getState().sessions.find((s) => s.sessionId === sessionId)
    return live ?? stateRef.current.sessionsById.get(sessionId)
  }, [])

  const openPageSession = useCallback(
    (sessionId: string): OpenSessionOutcome => {
      const target = resolveSessionRecord(sessionId)
      if (!target) {
        return {
          status: 'unavailable',
          reason: missingReason(stateRef.current, sessionId)
        }
      }
      if (target.management === 'archived' || target.dispatchStatus === 'uncertain') {
        stateRef.current.onInspectSession(sessionId)
        return { status: 'inspected' }
      }
      if (stateRef.current.waiting) {
        return { status: 'unavailable', reason: 'host_not_ready' }
      }
      return stateRef.current.openWorkbenchSession(sessionId)
    },
    [resolveSessionRecord]
  )

  const selectWorkspaceSessionNow = useCallback(
    (sessionId: string, fromPending = false, preferWorkspace?: boolean): OpenSessionOutcome => {
      const target = resolveSessionRecord(sessionId)
      if (!target) {
        return {
          status: 'unavailable',
          reason: missingReason(stateRef.current, sessionId)
        }
      }
      if (target.management === 'archived' || target.dispatchStatus === 'uncertain') {
        stateRef.current.onInspectSession(sessionId)
        return { status: 'inspected' }
      }
      if (stateRef.current.waiting) {
        return { status: 'unavailable', reason: 'host_not_ready' }
      }
      const outcome = stateRef.current.openWorkbenchSession(sessionId)
      if (outcome.status !== 'opened') return outcome
      if (pendingRef.current) setPending(null)
      stateRef.current.onMarkPushNavigation()
      stateRef.current.onSetActivePageNull()
      const orig = delegationOrigin(target, stateRef.current.localNodeId)
      const fromBot = !preferWorkspace && Boolean(stateRef.current.activeBotId && orig?.parentBotId === stateRef.current.activeBotId)
      if (!fromBot) {
        const ownerBotId = stateRef.current.botsBySession.get(sessionId)?.botId ?? target.botId ?? null
        stateRef.current.onSetActiveBot(ownerBotId)
        if (!ownerBotId && target.workspaceId && target.workspaceId !== BOT_INTERNAL_WORKSPACE_ID) {
          stateRef.current.onSetActiveWorkspace(target.workspaceId)
        }
      }
      stateRef.current.onSessionOpenedInWorkspace?.(fromPending)
      return { status: 'opened' }
    },
    [resolveSessionRecord, setPending]
  )

  const openPageTargetNow = useCallback(
    (target: PageSelection, replace?: boolean): OpenSessionOutcome => {
      const outcome = stateRef.current.pageHistoryOpen(target, openPageSession, replace)
      if (outcome.status === 'opened') {
        if (pendingRef.current) setPending(null)
        stateRef.current.onPageNavigated?.(replace)
      }
      return outcome
    },
    [openPageSession, setPending]
  )

  const requestOpenSession = useCallback(
    (sessionId: string, options: RequestOpenSessionOptions): OpenSessionOutcome => {
      const current = stateRef.current
      if (options.mode === 'page' && options.pageTarget) {
        if (!options.waitIfPending) {
          return openPageTargetNow(options.pageTarget, options.replace)
        }
        const existing = resolveSessionRecord(sessionId)
        if (existing && (existing.management === 'archived' || existing.dispatchStatus === 'uncertain')) {
          current.onInspectSession(sessionId)
          const inspected: OpenSessionOutcome = { status: 'inspected' }
          options.onSettled?.(inspected)
          return inspected
        }
        if (current.isHostOffline(sessionId)) {
          const offline: OpenSessionOutcome = { status: 'unavailable', reason: 'offline' }
          options.onSettled?.(offline)
          return offline
        }
        if (!current.waiting && current.resources.some((r) => r.sessionId === sessionId)) {
          const immediate = openPageTargetNow(options.pageTarget, options.replace)
          if (immediate.status === 'opened' || immediate.status === 'inspected') {
            options.onSettled?.(immediate)
            return immediate
          }
        }
        setPending({
          sessionId,
          mode: 'page',
          pageTarget: options.pageTarget,
          replace: options.replace,
          onSettled: options.onSettled,
          expiresAtMs: Date.now() + (options.timeoutMs ?? current.timeoutMs ?? PENDING_SESSION_TIMEOUT_MS)
        })
        return { status: 'pending' }
      }

      if (!options.waitIfPending) {
        return selectWorkspaceSessionNow(sessionId, false, options.preferWorkspace)
      }
      const existing = resolveSessionRecord(sessionId)
      if (existing && (existing.management === 'archived' || existing.dispatchStatus === 'uncertain')) {
        current.onInspectSession(sessionId)
        const inspected: OpenSessionOutcome = { status: 'inspected' }
        options.onSettled?.(inspected)
        return inspected
      }
      if (current.isHostOffline(sessionId)) {
        const offline: OpenSessionOutcome = { status: 'unavailable', reason: 'offline' }
        options.onSettled?.(offline)
        return offline
      }
      if (!current.waiting && current.resources.some((r) => r.sessionId === sessionId)) {
        const immediate = selectWorkspaceSessionNow(sessionId, false, options.preferWorkspace)
        if (immediate.status === 'opened' || immediate.status === 'inspected') {
          options.onSettled?.(immediate)
          return immediate
        }
      }
      setPending({
        sessionId,
        mode: 'workspace',
        preferWorkspace: options.preferWorkspace,
        onSettled: options.onSettled,
        expiresAtMs: Date.now() + (options.timeoutMs ?? current.timeoutMs ?? PENDING_SESSION_TIMEOUT_MS)
      })
      return { status: 'pending' }
    },
    [openPageTargetNow, resolveSessionRecord, selectWorkspaceSessionNow, setPending]
  )

  const openPageNavigation = useCallback(
    (target: PageSelection, options?: PageNavigationOpenOptions): OpenSessionOutcome => {
      if (!target.sessionId) {
        if (pendingRef.current) setPending(null)
        return openPageTargetNow(target, options?.replace)
      }
      return requestOpenSession(target.sessionId, {
        mode: 'page',
        pageTarget: target,
        replace: options?.replace,
        waitIfPending: options?.waitIfPending,
        onSettled: options?.onSettled
      })
    },
    [openPageTargetNow, requestOpenSession, setPending]
  )

  const cancelPendingSession = useCallback(
    (matchSessionId?: string, notifyReason?: OpenSessionUnavailableReason) => {
      const current = pendingRef.current
      if (!current) return
      if (matchSessionId !== undefined && current.sessionId !== matchSessionId) return
      setPending(null)
      if (notifyReason) {
        current.onSettled?.({ status: 'unavailable', reason: notifyReason })
      }
    },
    [setPending]
  )

  // Fulfill pending session open once the session has entered resources and
  // useWorkbench's useLayoutEffect has committed host.sync(storageKey, resources).
  useEffect(() => {
    if (!pendingOpen || !params.connectionKey || params.waiting) return
    const target = resolveSessionRecord(pendingOpen.sessionId)
    if (target && (target.management === 'archived' || target.dispatchStatus === 'uncertain')) {
      setPending(null)
      if (pendingOpen.mode === 'page') {
        stateRef.current.onInspectSession(pendingOpen.sessionId)
      }
      pendingOpen.onSettled?.({ status: 'inspected' })
      return
    }
    if (!target || !params.resources.some((r) => r.sessionId === pendingOpen.sessionId)) return

    if (pendingOpen.mode === 'page' && pendingOpen.pageTarget) {
      const outcome = openPageTargetNow(pendingOpen.pageTarget, pendingOpen.replace)
      if (outcome.status === 'unavailable' && outcome.reason === 'host_not_ready') return
      setPending(null)
      pendingOpen.onSettled?.(outcome)
      return
    }

    const outcome = selectWorkspaceSessionNow(pendingOpen.sessionId, true, pendingOpen.preferWorkspace)
    if (outcome.status === 'unavailable' && outcome.reason === 'host_not_ready') return
    setPending(null)
    pendingOpen.onSettled?.(outcome)
  }, [
    pendingOpen,
    params.connectionKey,
    params.waiting,
    params.resources,
    params.sessionsById,
    openPageTargetNow,
    resolveSessionRecord,
    selectWorkspaceSessionNow,
    setPending
  ])

  // Watchdog timer so a missing/offline pending session never hangs indefinitely
  // or permanently blocks focusedScope synchronization.
  useEffect(() => {
    if (!pendingOpen) return
    const remaining = Math.max(0, pendingOpen.expiresAtMs - Date.now())
    const timer = window.setTimeout(() => {
      if (pendingRef.current !== pendingOpen) return
      setPending(null)
      pendingOpen.onSettled?.({
        status: 'unavailable',
        reason: stateRef.current.isHostOffline(pendingOpen.sessionId) ? 'offline' : 'host_not_ready'
      })
    }, remaining)
    return () => window.clearTimeout(timer)
  }, [pendingOpen, setPending])

  return {
    pendingSessionId: pendingOpen?.sessionId ?? null,
    openPageSession,
    openPageNavigation,
    requestOpenSession,
    cancelPendingSession
  }
}
