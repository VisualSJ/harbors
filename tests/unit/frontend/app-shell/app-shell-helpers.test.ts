import { pickDefaultCatalogEntry } from '../../../../frontend/agent-ui/index.js'
import { botConversationStatus } from '../../../../frontend/feature-bot/index.js'
import type { AgentCatalogEntry, SessionRecord } from '@harbor/contracts'
import { describe, expect, it } from 'vitest'
import {
  canLaunchAgentSelection,
  computeReconnectBackoffMs,
  computeTotalAttentionCount,
  deriveBotRailStatus,
  formatRelativeTime,
  formatSessionSubtitle,
  groupSessions,
  isInstallCommandHint,
  isUnrecoverableConnectionError,
  resolveDefaultAgentMode
} from '../../../../frontend/app-shell/internal/app-shell-helpers.js'

const MOCK_CATALOG: readonly AgentCatalogEntry[] = [
  {
    kind: 'antigravity',
    displayName: 'Antigravity (agy)',
    description: 'Antigravity coding agent',
    defaultCommand: 'agy',
    supportsStructured: true,
    supportsPty: true,
    installed: true,
    resolvedBinaryPath: '/usr/local/bin/agy',
    source: 'builtin'
  },
  {
    kind: 'codex',
    displayName: 'Codex CLI',
    description: 'OpenAI Codex agent',
    defaultCommand: 'codex',
    supportsStructured: true,
    supportsPty: true,
    installHint: 'npm install -g @openai/codex',
    installed: false,
    resolvedBinaryPath: null,
    source: 'builtin'
  },
  {
    kind: 'generic',
    displayName: 'Generic Terminal CLI',
    description: 'Any interactive CLI in terminal mode',
    defaultCommand: 'sh',
    supportsStructured: false,
    supportsPty: true,
    installed: true,
    resolvedBinaryPath: '/bin/sh',
    source: 'builtin'
  }
]

describe('app-shell beginner UX helpers', () => {
  it('respects manual agent choice until the entry disappears from the catalog', () => {
    expect(pickDefaultCatalogEntry(MOCK_CATALOG)?.kind).toBe('antigravity')
    expect(pickDefaultCatalogEntry(MOCK_CATALOG, 'generic')?.kind).toBe('generic')
    expect(pickDefaultCatalogEntry(MOCK_CATALOG, 'codex')?.installed).toBe(false)
    const structured = MOCK_CATALOG.filter(entry => entry.supportsStructured)
    expect(pickDefaultCatalogEntry(structured, 'generic')?.kind).toBe('antigravity')
    expect(pickDefaultCatalogEntry([], 'generic')).toBeNull()
  })

  it('always resets mode to structured for structured-capable agents (fixes sticky pty bug)', () => {
    const generic = MOCK_CATALOG[2]!
    const codex = MOCK_CATALOG[1]!
    const antigravity = MOCK_CATALOG[0]!

    expect(resolveDefaultAgentMode(generic)).toBe('pty')
    expect(resolveDefaultAgentMode(codex)).toBe('structured')
    expect(resolveDefaultAgentMode(antigravity)).toBe('structured')
  })

  it('disables launching uninstalled agents unless a custom command override is set', () => {
    const installed = MOCK_CATALOG[0]!
    const uninstalled = MOCK_CATALOG[1]!

    expect(canLaunchAgentSelection('ws-1', installed, '')).toBe(true)
    expect(canLaunchAgentSelection('ws-1', uninstalled, '')).toBe(false)
    expect(canLaunchAgentSelection('ws-1', uninstalled, '   ')).toBe(false)
    expect(canLaunchAgentSelection('ws-1', uninstalled, '/opt/bin/codex')).toBe(true)
    expect(canLaunchAgentSelection(null, installed, '')).toBe(false)
  })

  it('detects shell install commands vs prose hints', () => {
    expect(isInstallCommandHint('npm install -g @openai/codex')).toBe(true)
    expect(isInstallCommandHint('brew install ripgrep')).toBe(true)
    expect(isInstallCommandHint('Provide an ACP-compatible CLI binary')).toBe(false)
    expect(isInstallCommandHint(undefined)).toBe(false)
  })

  it('formats compact relative timestamps cleanly in en and zh', () => {
    const now = 1_700_000_000_000
    expect(formatRelativeTime(now - 5_000, now)).toBe('now')
    expect(formatRelativeTime(now - 59_999, now)).toBe('now')
    expect(formatRelativeTime(now - 60_000, now)).toBe('1m')
    expect(formatRelativeTime(now - 45_000, now, 'zh')).toBe('刚刚')
    expect(formatRelativeTime(now - 3 * 60_000, now)).toBe('3m')
    expect(formatRelativeTime(now - 2 * 3_600_000, now)).toBe('2h')
    expect(formatRelativeTime(now - 3 * 86_400_000, now)).toBe('3d')

    expect(formatRelativeTime(now - 5_000, now, 'zh')).toBe('刚刚')
    expect(formatRelativeTime(now - 3 * 60_000, now, 'zh')).toBe('3分钟前')
    expect(formatRelativeTime(now - 2 * 3_600_000, now, 'zh')).toBe('2小时前')
    expect(formatRelativeTime(now - 3 * 86_400_000, now, 'zh')).toBe('3天前')
  })

  it('differentiates active and read-only ended session subtitles in en and zh without dormant jargon', () => {
    expect(
      formatSessionSubtitle({ agentKind: 'antigravity', agentMode: 'structured' }, 'idle')
    ).toBe('antigravity · Chat')
    expect(
      formatSessionSubtitle({ agentKind: 'antigravity', agentMode: 'structured' }, 'dormant')
    ).toBe('antigravity · Chat')
    expect(
      formatSessionSubtitle({ agentKind: 'antigravity', agentMode: 'structured' }, 'exited')
    ).toBe('antigravity · Ended (read-only)')
    expect(formatSessionSubtitle({ agentKind: 'codex', agentMode: 'pty' }, 'running')).toBe(
      'Detected CLI · codex'
    )
    expect(formatSessionSubtitle({ agentKind: null, agentMode: 'none' }, 'idle')).toBe('Terminal')
    expect(formatSessionSubtitle({ agentKind: null, agentMode: 'none' }, 'exited')).toBe(
      'Terminal · Ended (read-only)'
    )

    expect(
      formatSessionSubtitle({ agentKind: 'antigravity', agentMode: 'structured' }, 'idle', 'zh')
    ).toBe('antigravity · 对话')
    expect(
      formatSessionSubtitle({ agentKind: 'antigravity', agentMode: 'structured' }, 'dormant', 'zh')
    ).toBe('antigravity · 对话')
    expect(
      formatSessionSubtitle({ agentKind: 'antigravity', agentMode: 'structured' }, 'exited', 'zh')
    ).toBe('antigravity · 已结束（只读）')
    expect(formatSessionSubtitle({ agentKind: null, agentMode: 'none' }, 'idle', 'zh')).toBe('终端')
  })
})

it('keeps shell identity through CLI detection, distinguishes PTY agents and groups archived sessions', () => {
  const shell: SessionRecord = {
    sessionKind: 'terminal', runtimeKind: 'pty', sessionId: 's1', workspaceId: 'w1',
    cwd: '/', title: 'shell', agentMode: 'none', agentKind: null, status: 'idle',
    cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
  }
  const agent: SessionRecord = { ...shell, sessionKind: 'agent', sessionId: 's2', agentMode: 'pty' }
  const archived: SessionRecord = { ...agent, sessionId: 's3', management: 'archived' }
  for (const agentKind of ['codex', 'claude', null]) {
    const detected: SessionRecord = { ...shell, agentKind, agentMode: agentKind ? 'pty' : 'none' }
    expect(groupSessions([detected, agent, archived])).toEqual({
      agent: [agent], terminal: [detected], archived: [archived]
    })
  }
})

describe('Bot sidebar status', () => {
  it('keeps background work visible regardless of conversation order', () => {
    const main = { status: 'dormant' } as const
    const task = { status: 'running' } as const
    expect(botConversationStatus([main, task])).toBe('running')
    expect(botConversationStatus([task, main])).toBe('running')
    expect(botConversationStatus([main, { ...task, management: 'archived' }])).toBe('dormant')
    expect(botConversationStatus([main, { status: 'idle' }])).toBe('idle')
    expect(botConversationStatus([])).toBe('idle')
  })

  it('prioritizes approvals and input over running work and errors', () => {
    const ordered = ['waiting_approval', 'waiting_input', 'running', 'error', 'idle', 'dormant', 'exited'] as const
    ordered.forEach((expected, i) => {
      const chats = ordered.slice(i).map(status => ({ status }))
      expect(botConversationStatus(chats)).toBe(expected)
      expect(botConversationStatus(chats.reverse())).toBe(expected)
    })
    expect(botConversationStatus([{ status: 'running', pendingApprovalCount: 1 }])).toBe('waiting_approval')
    expect(
      deriveBotRailStatus([
        {
          sessionId: 'chat-input',
          workspaceId: '__harbor_bots__',
          botId: 'bot-1',
          cwd: '/tmp',
          title: 'Needs Reply',
          agentMode: 'structured',
          agentKind: 'codex',
          status: 'waiting_input',
          cols: 80,
          rows: 24,
          createdAtMs: 1,
          updatedAtMs: 2
        }
      ])
    ).toEqual({ pending: true, running: false, error: false })
    expect(
      deriveBotRailStatus(
        [],
        [
          {
            sessionId: 'worker-err',
            workspaceId: 'ws-1',
            cwd: '/tmp',
            title: 'Failed Worker',
            agentMode: 'structured',
            agentKind: 'codex',
            status: 'exited',
            dispatchStatus: 'failed',
            cols: 80,
            rows: 24,
            createdAtMs: 1,
            updatedAtMs: 2
          }
        ]
      )
    ).toEqual({ pending: false, running: false, error: true })
  })

  it('deduplicates parent execution.pendingApprovalCount against child Worker pendingApprovalCount (fixes LeftSidebarToggle double-count bug)', () => {
    const base: SessionRecord = {
      sessionId: 'parent-1',
      workspaceId: '__harbor_bots__',
      botId: 'bot-1',
      cwd: '/tmp',
      title: 'Parent Chat',
      agentMode: 'structured',
      agentKind: 'antigravity',
      status: 'idle',
      pendingApprovalCount: 0,
      execution: {
        status: 'waiting_approval',
        sessionId: 'worker-1',
        pendingApprovalCount: 1,
        pendingWork: true,
        needsVerification: false,
        failedWork: false,
        reason: 'worker'
      },
      cols: 80,
      rows: 24,
      createdAtMs: 1,
      updatedAtMs: 2
    }
    const childWorker: SessionRecord = {
      ...base,
      sessionId: 'worker-1',
      workspaceId: 'ws-1',
      botId: null,
      title: 'Child Worker',
      status: 'waiting_approval',
      pendingApprovalCount: 1,
      execution: {
        status: 'waiting_approval',
        sessionId: 'worker-1',
        pendingApprovalCount: 1,
        pendingWork: false,
        needsVerification: false,
        failedWork: false
      },
      createdByBotId: 'bot-1',
      createdBySessionId: 'parent-1'
    }

    // Must be 1, NOT 2!
    expect(computeTotalAttentionCount([base, childWorker])).toBe(1)
    // If child session is not loaded yet, parent aggregated execution count (1) is still preserved
    expect(computeTotalAttentionCount([base])).toBe(1)
    // Archived sessions do not count
    expect(
      computeTotalAttentionCount([{ ...childWorker, management: 'archived' }])
    ).toBe(0)
  })

  it('lights up ScopeRail Bot running dot when parent chat is idle locally but execution.status is running (fixes ScopeRail running dot bug)', () => {
    const parentWaitingOnRunningWorker: SessionRecord = {
      sessionId: 'parent-run',
      workspaceId: '__harbor_bots__',
      botId: 'bot-1',
      cwd: '/tmp',
      title: 'Parent Chat',
      agentMode: 'structured',
      agentKind: 'antigravity',
      status: 'idle',
      execution: {
        status: 'running',
        sessionId: 'worker-run',
        pendingApprovalCount: 0,
        pendingWork: true,
        needsVerification: false,
        failedWork: false,
        reason: 'worker'
      },
      cols: 80,
      rows: 24,
      createdAtMs: 1,
      updatedAtMs: 2
    }
    expect(deriveBotRailStatus([parentWaitingOnRunningWorker])).toEqual({
      pending: false,
      running: true,
      error: false
    })
  })

  it('computes exponential reconnect backoff (1s -> 2s -> 4s -> 8s -> 16s -> 30s) with ±20% jitter and detects unrecoverable errors', () => {
    const mid = () => 0.5
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => computeReconnectBackoffMs(n, mid))).toEqual([
      1_000,
      2_000,
      4_000,
      8_000,
      16_000,
      30_000,
      30_000
    ])
    expect(computeReconnectBackoffMs(0, () => 0)).toBe(800)
    expect(computeReconnectBackoffMs(0, () => 1)).toBe(1_200)
    expect(computeReconnectBackoffMs(5, () => 0)).toBe(24_000)
    expect(computeReconnectBackoffMs(5, () => 1)).toBe(36_000)

    const base = {
      state: 'error' as const,
      wsUrl: 'ws://127.0.0.1:4311/ws',
      error: 'ECONNREFUSED',
      serverInfo: null
    }
    expect(isUnrecoverableConnectionError(base)).toBe(false)
    expect(isUnrecoverableConnectionError({ ...base, authFailed: true })).toBe(true)
    expect(isUnrecoverableConnectionError({ ...base, versionMismatch: true })).toBe(true)
    expect(isUnrecoverableConnectionError({ ...base, lanStopped: true })).toBe(true)
    expect(isUnrecoverableConnectionError({ ...base, revoked: true })).toBe(true)
    expect(isUnrecoverableConnectionError({ ...base, needsLaunch: true })).toBe(true)
    expect(
      isUnrecoverableConnectionError({
        ...base,
        compatError: {
          code: 'COMPAT_STEP_MISSING',
          layer: 'rpc',
          localVersion: 1,
          remoteVersion: 2,
          upgradeTarget: 'frontend',
          message: 'Upgrade required'
        }
      })
    ).toBe(true)
  })
})
