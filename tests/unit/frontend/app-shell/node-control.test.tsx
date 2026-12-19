import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { t, type TranslatorFn } from '../../../../frontend/design-system/index.js'
import { connected, connectionLabel } from '../../../../frontend/app-shell/internal/Nodes.js'
import { retainedOffline } from '../../../../frontend/app-shell/internal/NodeWorkbench.js'
import { WorkspaceEmptyState } from '../../../../frontend/app-shell/internal/ShellChrome.js'
import { AgentChatPane } from '../../../../frontend/feature-agent-chat/index.js'

const zh: TranslatorFn = (key, params) => t(key, params, 'zh')
const peer = { nodeId: 'host', online: true, supportsControl: true, workbench: false }

it('only aggregates hosts which explicitly granted this console control', () => {
  expect(connected(peer)).toBe(false)
  expect(connected({ ...peer, allowWorkbench: true })).toBe(false)
  const allowed = { ...peer, workbench: true }
  expect(connected(allowed)).toBe(true)
  expect(connected({ ...allowed, online: false })).toBe(false)
  expect(connected({ ...allowed, paused: true })).toBe(false)
  expect(connected({ ...allowed, supportsControl: false })).toBe(false)
})

it('retains cached history for temporarily offline paired peers without retaining paused or unapproved peers', () => {
  const allowed = { ...peer, workbench: true }
  expect(retainedOffline({ ...allowed, online: false })).toBe(true)
  expect(retainedOffline({ ...allowed, online: false, paused: true })).toBe(false)
  expect(retainedOffline({ ...peer, online: false, workbench: false })).toBe(false)
  expect(retainedOffline(allowed)).toBe(false)
})

it('distinguishes who should confirm a pairing and when the peer needs an update', () => {
  expect(connectionLabel(peer, zh)).toBe('待本机确认')
  expect(connectionLabel({ ...peer, address: 'example:100' }, zh)).toBe('待对方确认')
  expect(connectionLabel({ ...peer, supportsControl: false }, zh)).toBe('需更新')
  expect(connectionLabel({ ...peer, workbench: true }, zh)).toBe('已连接')
})

it('shows an in-panel read-only notice and disables writes when viewing an offline host project or chat', () => {
  const emptyHtml = renderToStaticMarkup(
    <WorkspaceEmptyState
      hasWorkspaces={true}
      activeWorkspace={{
        workspaceId: 'node-b:ws-1',
        name: 'RemoteRepo',
        path: '/srv/repo',
        repoPath: '/srv/repo',
        branch: 'main',
        isMainWorktree: true,
        createdAtMs: 1
      }}
      hostOffline={true}
      connected={true}
      hasConnectionKey={true}
      supportsStructured={true}
      supportsPty={true}
      onOpenProject={() => {}}
      onCreateBot={() => {}}
      onAddAgent={() => {}}
      onAddTerminal={() => {}}
    />
  )
  expect(emptyHtml).toContain(t('nodes.hostOfflineReadonly'))
  expect(emptyHtml).toContain('disabled=""')

  const chatHtml = renderToStaticMarkup(
    <AgentChatPane
      sessionId="node-b:sess-1"
      hostOffline={true}
      record={{
        sessionId: 'node-b:sess-1',
        workspaceId: 'node-b:ws-1',
        cwd: '/srv/repo',
        title: 'Remote Session',
        agentKind: 'codex',
        agentMode: 'structured',
        runtimeKind: 'structured',
        status: 'dormant',
        cols: 80,
        rows: 24,
        capabilities: ['send', 'configure'],
        createdAtMs: 1,
        updatedAtMs: 1
      }}
    />
  )
  expect(chatHtml).toContain(t('nodes.hostOfflineReadonly'))
})
