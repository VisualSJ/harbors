import { expect, it } from 'vitest'
import { hostKey, type SessionRecord } from '@harbor/contracts'
import { delegationOrigin, directComposerWorkers } from '../../../../frontend/app-shell/internal/app-shell-helpers.js'
import { sessionsForPicker } from '../../../../frontend/app-shell/internal/SessionPicker.js'
import { workbenchPlugin } from '../../../../frontend/app-shell/internal/workbench-plugin.js'
import { botPlugin } from '../../../../frontend/feature-bot/index.js'

const HOST_A = 'a'.repeat(64)
const HOST_B = 'b'.repeat(64)

function makeSession(patch: Partial<SessionRecord> & Pick<SessionRecord, 'sessionId' | 'workspaceId'>): SessionRecord {
  return {
    cwd: '/tmp',
    title: patch.sessionId,
    agentMode: 'structured',
    agentKind: 'claude',
    status: 'idle',
    management: 'active',
    cols: 120,
    rows: 36,
    createdAtMs: 100,
    updatedAtMs: 200,
    ...patch
  }
}

it('resolves same-host and cross-host delegation origins and exposes delegated Bot sessions to both parent and target Bots', () => {
  const parentChat = makeSession({
    sessionId: 'sess_parent_a',
    workspaceId: '__harbor_bots__',
    botId: 'bot_alpha',
    title: 'Parent Chat'
  })
  const localDelegated = makeSession({
    sessionId: 'sess_child_local',
    workspaceId: '__harbor_bots__',
    botId: 'bot_beta_local',
    createdByBotId: 'bot_alpha',
    createdBySessionId: 'sess_parent_a',
    delegatedFrom: {
      botId: 'bot_alpha',
      botName: 'Alpha',
      sessionId: 'sess_parent_a'
    },
    title: 'Local Delegated Session'
  })
  // Viewed on Host A's browser: remote session lives on HOST_B, originated from HOST_A
  const remoteDelegatedOnHostA = makeSession({
    sessionId: hostKey(HOST_B, 'sess_child_remote'),
    workspaceId: hostKey(HOST_B, '__harbor_bots__'),
    botId: hostKey(HOST_B, 'bot_beta_remote'),
    delegatedFrom: {
      hostId: HOST_A,
      hostName: 'Studio',
      botId: 'bot_alpha',
      botName: 'Alpha',
      sessionId: 'sess_parent_a'
    },
    title: 'Remote Delegated Session'
  })

  expect(delegationOrigin(localDelegated, HOST_A)).toEqual({
    parentBotId: 'bot_alpha',
    parentSessionId: 'sess_parent_a',
    botName: 'Alpha'
  })
  expect(delegationOrigin(remoteDelegatedOnHostA, HOST_A)).toEqual({
    parentBotId: 'bot_alpha',
    parentSessionId: 'sess_parent_a',
    hostId: HOST_A,
    hostName: 'Studio',
    botName: 'Alpha'
  })
  // Viewed on Host B's own browser (localNodeId = HOST_B): parent is qualified with HOST_A
  const remoteDelegatedOnHostB = makeSession({
    sessionId: 'sess_child_remote',
    workspaceId: '__harbor_bots__',
    botId: 'bot_beta_remote',
    delegatedFrom: {
      hostId: HOST_A,
      hostName: 'Studio',
      botId: 'bot_alpha',
      botName: 'Alpha',
      sessionId: 'sess_parent_a'
    },
    title: 'Remote Delegated Session'
  })
  expect(delegationOrigin(remoteDelegatedOnHostB, HOST_B)).toEqual({
    parentBotId: hostKey(HOST_A, 'bot_alpha'),
    parentSessionId: hostKey(HOST_A, 'sess_parent_a'),
    hostId: HOST_A,
    hostName: 'Studio',
    botName: 'Alpha'
  })

  const allOnHostA = [parentChat, localDelegated, remoteDelegatedOnHostA]

  // Parent Bot Alpha keeps ONLY its clean main chat in `chats` (outbound child Workers are hidden from Bot SessionPicker and collected in the composer peeking Worker mascot)
  const alphaView = sessionsForPicker(allOnHostA, botPlugin.feature, 'bot_alpha', HOST_A)
  expect(alphaView.chats.map((s) => s.sessionId)).toEqual(['sess_parent_a'])
  expect(alphaView.workers).toHaveLength(0)

  // Target Bot Beta (remote) preserves the incoming 1-hop delegated session as its own main session in `chats`
  const betaRemoteView = sessionsForPicker(allOnHostA, botPlugin.feature, hostKey(HOST_B, 'bot_beta_remote'), HOST_A)
  expect(betaRemoteView.chats.map((s) => s.sessionId)).toEqual([hostKey(HOST_B, 'sess_child_remote')])
  expect(betaRemoteView.workers).toHaveLength(0)

  // Project scope keeps active & finished project Workers in `workers` unchanged
  const projectWorker = makeSession({
    sessionId: 'sess_proj_worker',
    workspaceId: 'ws_harbors',
    botId: null,
    createdByBotId: 'bot_alpha',
    createdBySessionId: 'sess_parent_a',
    title: 'Project Worker'
  })
  const projectChat = makeSession({
    sessionId: 'sess_proj_main',
    workspaceId: 'ws_harbors',
    botId: null,
    title: 'Project Main Chat'
  })
  const projectView = sessionsForPicker([projectChat, projectWorker], workbenchPlugin.feature, 'ws_harbors', HOST_A)
  expect(projectView.chats.map((s) => s.sessionId)).toEqual(['sess_proj_main'])
  expect(projectView.workers.map((s) => s.sessionId)).toEqual(['sess_proj_worker'])
})

it('only lists immediate children at the composer, excluding siblings and inferred parents', () => {
  const [child, sibling, leaf, orphan] = ['child', 'sibling', 'leaf', 'orphan']
    .map(sessionId => makeSession({ sessionId, workspaceId: 'w' }))
  const workers = new Map([['root', [child!, sibling!, orphan!]], ['child', [leaf!]]])
  const orphans = new Map([['orphan', 'root']])
  expect(directComposerWorkers('root', workers, orphans)).toEqual([child, sibling])
  expect(directComposerWorkers('child', workers, orphans)).toEqual([leaf])
  expect(directComposerWorkers('sibling', workers, orphans)).toEqual([])
  expect(directComposerWorkers('leaf', workers, orphans)).toEqual([])
})
