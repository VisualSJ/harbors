import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import {
  createHarborError, err, MAX_SESSION_TITLE_LENGTH, ok, resourceHost, truncateUtf16Safe,
  type AgentCatalogEntry, type DefaultsRow, type Result, type SessionRecord
} from '@harbor/contracts'
import { useT } from '../../design-system/index.js'
import { sharedProtocolClient } from '../../protocol-client/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { settings, type useDefaults } from '../../state-settings/index.js'
import { useTerminalsStore } from '../../state-terminals/index.js'
import type { PageCreateSessionRequest } from './PluginPage.js'
import { hasProjectHistory, projectLaunch } from './project-launch.js'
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
  rows: readonly DefaultsRow[] | undefined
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
        const created = await useBotsStore.getState().createConversation(req.targetId, cleanTitle)
        if (!created) {
          return fail(
            'INTERNAL',
            useBotsStore.getState().error || t('pageSession.createBotChatFailed')
          )
        }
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
      let targetCatalog = targetHost ? (targetHost === settingsHost ? remoteDefaults.catalog : []) : catalog
      let targetRows = targetHost ? (targetHost === settingsHost ? remoteDefaults.data?.rows : undefined) : rows
      // The project menu also works on an unselected host. Only fetch its
      // snapshot when browser history could affect the host's own choice.
      if (targetHost && (!targetRows || !targetCatalog.length) && hasProjectHistory(req.targetId)) {
        const connection = sharedProtocolClient.getConnectionSnapshot()
        const seq = seqRef.current
        const [snapshot, entries] = await Promise.all([
          settings.read(targetHost),
          sharedProtocolClient.callHost<AgentCatalogEntry[]>(targetHost, 'agent.catalog', {})
        ])
        if (!mountedRef.current || seq !== seqRef.current || connection !== sharedProtocolClient.getConnectionSnapshot() ||
            !latest.current.canMutateHost(req.targetId) || !latest.current.workspacesById.has(req.targetId)) {
          return fail('UNAVAILABLE', t('pageSession.projectUnavailable'))
        }
        targetRows = snapshot.ok ? snapshot.value?.rows : undefined
        targetCatalog = entries.ok ? entries.value : []
      }
      const created = await useAgentsStore.getState().createAgent({
        workspaceId: req.targetId,
        ...projectLaunch(req.targetId, targetRows ? targetCatalog : [], targetRows ?? []),
        mode: 'structured',
        ...(cleanTitle ? { title: cleanTitle } : {}),
        lazy: true
      })
      if (!created) {
        return fail(
          'INTERNAL',
          useAgentsStore.getState().error || t('pageSession.createProjectChatFailed')
        )
      }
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
