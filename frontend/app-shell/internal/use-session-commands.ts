import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import {
  createHarborError, err, MAX_SESSION_TITLE_LENGTH, ok, resolveDefaults, resourceHost, truncateUtf16Safe,
  type AgentCatalogEntry, type DefaultsRow, type Result, type SessionRecord
} from '@harbor/contracts'
import { resolveInstantProjectLaunch } from '../../agent-ui/index.js'
import { useT } from '../../design-system/index.js'
import { sharedProtocolClient } from '../../protocol-client/index.js'
import { setSessionTaskPrefill, useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import type { useDefaults } from '../../state-settings/index.js'
import { useTerminalsStore } from '../../state-terminals/index.js'
import type { PageCreateSessionRequest } from './PluginPage.js'
import { lastProjectLaunch } from './project-launch.js'
import type { useSessionNavigation } from './session-navigation.js'

interface Context {
  connectionKey: string
  targetKey: string
  activeWorkspaceId: string | null
  botsById: ReadonlyMap<string, unknown>
  workspacesById: ReadonlyMap<string, unknown>
  supports: (kind: 'structured' | 'pty') => boolean
  canMutateHost: (id: string) => boolean
  isHostOffline: (id: string) => boolean
  settingsHost: string
  remoteDefaults: ReturnType<typeof useDefaults>
  catalog: readonly AgentCatalogEntry[]
  rows: readonly DefaultsRow[]
  requestOpenSession: ReturnType<typeof useSessionNavigation>['requestOpenSession']
}

// Task association and resource creation share validation, defaults and publication.
// Only explicit workspace commands navigate on success.
export function useSessionCommands(context: Context) {
  const { connectionKey, targetKey, activeWorkspaceId, supports, canMutateHost, botsById,
    workspacesById, settingsHost, remoteDefaults, catalog, rows, isHostOffline } = context
  const t = useT()
  const latest = useRef(context)
  latest.current = context
  const seqRef = useRef(0)
  const mountedRef = useRef(false)
  const [failure, setFailure] = useState('')
  useLayoutEffect(() => {
    mountedRef.current = true
    setFailure('')
    return () => {
      mountedRef.current = false
      seqRef.current++
    }
  }, [connectionKey, targetKey])
  const create = useCallback(
    async (req: PageCreateSessionRequest, entry?: AgentCatalogEntry): Promise<Result<SessionRecord>> => {
      const fail = (
        code: 'UNAVAILABLE' | 'NOT_FOUND' | 'INTERNAL',
        message: string
      ): Result<SessionRecord> => err(createHarborError(code, message))
      if (!connectionKey) {
        return fail('UNAVAILABLE', t('pageSession.notConnected'))
      }
      if (!canMutateHost(req.targetId)) {
        return fail('UNAVAILABLE', t(isHostOffline(req.targetId) ? 'pageSession.hostOffline' : 'nodes.readonlyHint'))
      }
      const cleanTitle = truncateUtf16Safe(req.title.trim(), MAX_SESSION_TITLE_LENGTH)
      if (req.targetType === 'bot') {
        if (!botsById.has(req.targetId)) {
          return fail('NOT_FOUND', t('pageSession.botUnavailable'))
        }
        if (!supports('structured')) {
          return fail('UNAVAILABLE', t('pageSession.chatUnavailable'))
        }
        useBotsStore.getState().clearError()
        const sessionOptions =
          req.safetyMode || req.nativeLaunchMode
            ? {
                ...(req.safetyMode ? { safetyMode: req.safetyMode } : {}),
                ...(req.nativeLaunchMode ? { nativeLaunchMode: req.nativeLaunchMode } : {})
              }
            : undefined
        const created = await (sessionOptions
          ? useBotsStore.getState().createConversation(req.targetId, cleanTitle, sessionOptions)
          : useBotsStore.getState().createConversation(req.targetId, cleanTitle))
        if (!created) {
          return fail(
            'INTERNAL',
            useBotsStore.getState().error || t('pageSession.createBotChatFailed')
          )
        }
        if (req.prefillPrompt) setSessionTaskPrefill(created.sessionId, req.prefillPrompt)
        useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: created })
        return ok(created)
      }
      if (!workspacesById.has(req.targetId)) {
        return fail('NOT_FOUND', t('pageSession.projectUnavailable'))
      }
      if (req.targetType === 'terminal') {
        if (!supports('pty')) {
          return fail('UNAVAILABLE', t('pageSession.terminalUnavailable'))
        }
        const created = await useTerminalsStore.getState().createTerminal({
          command: entry && (entry.resolvedBinaryPath || entry.defaultCommand || entry.kind),
          workspaceId: req.targetId,
          ...(cleanTitle ? { title: cleanTitle } : {})
        })
        if (!created) {
          return fail(
            'INTERNAL',
            useTerminalsStore.getState().error || t('pageSession.createTerminalFailed')
          )
        }
        return ok(created)
      }
      if (!supports('structured')) {
        return fail('UNAVAILABLE', t('pageSession.chatUnavailable'))
      }
      useAgentsStore.getState().clearError()
      const targetHost = resourceHost(req.targetId)
      const hasTargetDefaults = !targetHost || targetHost === settingsHost
      const targetCatalog = targetHost ? (targetHost === settingsHost ? remoteDefaults.catalog : []) : catalog
      const targetRows = targetHost ? (targetHost === settingsHost ? remoteDefaults.data?.rows ?? [] : []) : rows
      const previous = hasTargetDefaults ? lastProjectLaunch(req.targetId, targetCatalog) : undefined
      const preferredAgent = previous?.agent ?? resolveDefaults(targetRows, {}).agent
      const basePick = hasTargetDefaults
        ? resolveInstantProjectLaunch(targetCatalog, { agent: preferredAgent })
        : undefined
      const chosenKind = basePick?.agentKind
      const pluginPref =
        hasTargetDefaults && chosenKind
          ? resolveDefaults(targetRows, { selected: chosenKind })
          : undefined
      const usePreviousModel = Boolean(previous && chosenKind && previous.agent === chosenKind)
      const launch =
        hasTargetDefaults && chosenKind
          ? {
              agentKind: chosenKind,
              model: usePreviousModel ? previous!.model : pluginPref?.model,
              effort: usePreviousModel ? previous!.effort : pluginPref?.effort,
              safetyMode: pluginPref?.safetyMode
            }
          : undefined
      const created = await useAgentsStore.getState().createAgent({
        workspaceId: req.targetId,
        agentKind: launch?.agentKind ?? 'codex',
        ...(!hasTargetDefaults || (!preferredAgent && !chosenKind) ? { useDefaultAgent: true } : {}),
        mode: 'structured',
        ...(launch?.model ? { model: launch.model } : {}),
        ...(launch?.effort ? { effort: launch.effort } : {}),
        ...(launch?.safetyMode ? { defaultSafetyMode: launch.safetyMode } : {}),
        ...(cleanTitle ? { title: cleanTitle } : {}),
        lazy: true
      })
      if (!created) {
        return fail(
          'INTERNAL',
          useAgentsStore.getState().error || t('pageSession.createProjectChatFailed')
        )
      }
      if (req.prefillPrompt) setSessionTaskPrefill(created.sessionId, req.prefillPrompt)
      useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: created })
      return ok(created)
    },
    [
      connectionKey,
      t,
      canMutateHost,
      isHostOffline,
      botsById,
      workspacesById,
      supports,
      settingsHost,
      remoteDefaults,
      catalog,
      rows
    ]
  )

  function open(sessionId: string) {
    const settled = (outcome: import('../../plugin-api/index.js').OpenSessionOutcome) => {
      if (mountedRef.current && outcome.status === 'unavailable') setFailure(t('pageSession.chatUnavailable'))
    }
    return latest.current.requestOpenSession(sessionId, {
      mode: 'workspace', waitIfPending: true, onSettled: settled
    })
  }

  async function launch(targetType: PageCreateSessionRequest['targetType'], targetId: string | null, entry?: AgentCatalogEntry) {
    if (!targetId) return
    const seq = ++seqRef.current
    const connection = sharedProtocolClient.getConnectionSnapshot()
    setFailure('')
    const result = await create({ targetType, targetId, title: entry?.displayName ?? '' }, entry)
    const current = latest.current
    if (!mountedRef.current || seq !== seqRef.current || targetKey !== current.targetKey ||
        connection !== sharedProtocolClient.getConnectionSnapshot() ||
        !(targetType === 'bot' ? current.botsById : current.workspacesById).has(targetId)) return
    if (!result.ok) return setFailure(result.error.message)
    open(result.value.sessionId)
  }

  return {
    failure, dismiss: () => setFailure(''), open,
    handleCreateTaskSession: (request: PageCreateSessionRequest) => create(request),
    handleNewProjectChat: (id = activeWorkspaceId) => launch('project', id),
    handleNewBotChat: (id: string) => launch('bot', id),
    handleNewTerminal: (id = activeWorkspaceId) => launch('terminal', id),
    handleLaunchPtyPlugin: (id: string, entry: AgentCatalogEntry) => launch('terminal', id, entry)
  }
}
