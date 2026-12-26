import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { t, type TranslatorFn } from '../../../../frontend/design-system/index.js'
import { connected, retainedOffline } from '../../../../frontend/state-connection/index.js'
import {
  NodeStatusMenu,
  connectionLabel,
  connectionTone
} from '../../../../frontend/feature-connection/index.js'
import { WorkspaceEmptyState } from '../../../../frontend/app-shell/internal/ShellChrome.js'
import { BotEmptyState } from '../../../../frontend/feature-bot/index.js'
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
  expect(emptyHtml).toContain('hb-dock-bar')
  expect(emptyHtml).toContain('hb-welcome')
  expect(emptyHtml).toContain('>main<')
  expect(emptyHtml).toContain('>/srv/repo<')

  const botEmptyHtml = renderToStaticMarkup(
    <BotEmptyState
      bot={{
        botId: 'node-b:bot-1',
        name: 'RemoteBot',
        purpose: 'Cross-repo planner',
        agentKind: 'claude',
        homePath: '/srv/bots/bot-1',
        createdAtMs: 1,
        updatedAtMs: 1
      }}
      hostLabel="Node B"
      leading={<button type="button">nav</button>}
      hostOffline={true}
      canCreate={false}
      onNewChat={() => {}}
    />
  )
  expect(botEmptyHtml).toContain(t('nodes.hostOfflineReadonly'))
  expect(botEmptyHtml).toContain('disabled=""')
  expect(botEmptyHtml).toContain('hb-dock-bar')
  expect(botEmptyHtml).toContain('hb-dock-bar__leading')
  expect(botEmptyHtml).toContain('hb-bot-home')
  expect(botEmptyHtml).toContain('Cross-repo planner')
  expect(botEmptyHtml).toContain(t('bot.wayOfWorking'))
  expect(botEmptyHtml).not.toContain(t('session.resumeRecent'))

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

it('aligns network and multi-host node status dots to 4-color × pulse/static rules', () => {
  expect(connectionTone('connected', zh)).toMatchObject({ tone: 'idle', pulse: false })
  expect(connectionTone('connecting', zh)).toMatchObject({ tone: 'running', pulse: true })
  expect(connectionTone('authenticating', zh)).toMatchObject({ tone: 'running', pulse: true })
  expect(connectionTone('reconnecting', zh)).toMatchObject({ tone: 'warning', pulse: true })
  expect(connectionTone('host_offline', zh)).toMatchObject({ tone: 'warning', pulse: false })
  expect(connectionTone('auth_failed', zh)).toMatchObject({ tone: 'error', pulse: false })
  expect(connectionTone('disconnected', zh)).toMatchObject({ tone: 'muted', pulse: false })

  const baseStatus: import('@harbor/contracts').NodeStatus = {
    nodeId: 'local-1',
    name: 'Studio',
    pairingVersion: 3,
    enabled: true,
    discovery: false,
    port: 4312,
    hosts: [],
    nearby: [],
    peers: []
  }

  const onlineHtml = renderToStaticMarkup(
    <NodeStatusMenu
      status={baseStatus}
      items={{}}
      connState="connected"
      onOpenConnection={() => {}}
    />
  )
  expect(onlineHtml).toContain('hb-status-dot--idle')
  expect(onlineHtml).not.toContain('hb-status-dot--pulse')

  const authConnectingHtml = renderToStaticMarkup(
    <NodeStatusMenu
      status={baseStatus}
      items={{}}
      connState="authenticating"
      onOpenConnection={() => {}}
    />
  )
  expect(authConnectingHtml).toContain('hb-status-dot--running hb-status-dot--pulse')

  const peerPendingHtml = renderToStaticMarkup(
    <NodeStatusMenu
      status={{
        ...baseStatus,
        peers: [
          {
            nodeId: 'peer-1',
            name: 'Mac-mini',
            online: true,
            supportsControl: true,
            workbench: false,
            linkState: 'pending_sas'
          }
        ]
      }}
      items={{}}
      connState="connected"
      onOpenConnection={() => {}}
    />
  )
  expect(peerPendingHtml).toContain('hb-status-dot--warning hb-status-dot--pulse')
})
