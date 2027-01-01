import * as agents from './state-agents/index.js'
import * as bots from './state-bots/index.js'
import * as connection from './state-connection/index.js'
import * as terminals from './state-terminals/index.js'
import * as workspaces from './state-workspaces/index.js'

import { sessionView } from './plugin-api/index.js'
import { StrictMode, Suspense, lazy, useContext } from 'react'
import { createRoot } from 'react-dom/client'
import { AgentInstallerContext } from './agent-ui/index.js'
import { AgentManagementDialog, agentPlugin, usagePlugin } from './feature-agent/index.js'
import { botPlugin } from './feature-bot/index.js'
import { connectionPlugin, LanGate } from './feature-connection/index.js'
import { settingsPlugin } from './feature-settings/index.js'
import { terminalPlugin } from './feature-terminal/index.js'
import {
  AppShell,
  hostModulesPlugin,
  SessionPresentation,
  workbenchPlugin,
  type ShellPlugin
} from './app-shell/index.js'
import {
  CpuIcon,
  BotIcon,
  initLocale,
  initTheme
} from './design-system/index.js'
import { RPC_METHOD, type DiagnosticsSnapshot } from '@harbor/contracts'
import { clientDiagnostics, sharedProtocolClient } from './protocol-client/index.js'
import { taskPlugin } from './feature-task/index.js'

function resetClientStores() {
  agents.useAgentsStore.getState().reset()
  bots.useBotsStore.getState().reset()
  terminals.useTerminalsStore.getState().reset()
  workspaces.useWorkspacesStore.getState().reset()
}

const DeveloperTools = lazy(async () => ({ default: (await import('./feature-developer/index.js')).DeveloperTools }))

const plugins: readonly ShellPlugin[] = [
  usagePlugin,
  settingsPlugin,
  workbenchPlugin,
  hostModulesPlugin,
  connectionPlugin,
  botPlugin,
  taskPlugin,
  agentPlugin,
  {
    id: 'harbor.chat',
    label: 'nav.agentChat',
    panels: [
      sessionView({
        id: 'chat.viewer',
        kind: 'structured',
        commandId: 'chat.open',
        menu: { id: 'chat.sessions', label: 'nav.agentChat', icon: <BotIcon size={15} aria-hidden /> },
        load: async () => {
          const { AgentChatPane } = await import('./feature-agent-chat/index.js')
          return function Chat({ sessionId, visible, focused }) {
            const presentation = useContext(SessionPresentation)
            const session = presentation(sessionId)
            return (
              <AgentChatPane
                {...session}
                sessionId={sessionId}
                visible={visible}
                focused={focused}
              />
            )
          }
        }
      })
    ]
  },
  terminalPlugin,
  {
    id: 'harbor.developer',
    label: 'dev.title',
    inspect: true,
    panels: [],
    settings: [{
      id: 'developer',
      label: 'dev.title',
      group: 'service',
      target: 'host',
      keywords: 'diagnostics trace 调用链 诊断 性能',
      navigation: {
        group: { label: 'dev.title', order: 40 },
        order: 1, icon: CpuIcon,
        tabs: [{ tab: 'feed', label: 'dev.feed' }, { tab: 'runtime', label: 'dev.runtime' }]
      },
      Page({ active, target, tab, inspect }) {
        const conn = connection.useConnectionSnapshot()
        const bootId = conn.serverInfo?.bootId
        const connectionKey = typeof bootId === 'string' ? bootId : conn.wsUrl ?? ''
        return (
          <Suspense fallback={null}>
            <DeveloperTools
              key={JSON.stringify([connectionKey, target])}
              visible={!!active}
              runtime={tab === 'runtime'}
              connected={conn.state === 'connected'}
              inspect={inspect}
              connectionKey={connectionKey}
              readClient={after => clientDiagnostics.read({ after, limit: 500 })}
              readServer={(after, signal) => sharedProtocolClient.callHost<DiagnosticsSnapshot>(
                target, RPC_METHOD.DIAGNOSTICS_READ, { after, limit: 500 }, 5000, { signal }
              )}
            />
          </Suspense>
        )
      }
    }]
  }
]

initTheme()
initLocale()

// Mobile Safari moves and resizes the visual viewport when the keyboard opens.
// Keep dialogs and the composer in the visible area without cancelling pinch zoom.
const viewport = window.visualViewport
if (viewport) {
  const fitViewport = () => {
    if (viewport.scale !== 1) return
    const style = document.documentElement.style
    style.setProperty('--hb-window-height', viewport.height + 'px')
    style.setProperty('--hb-window-top', viewport.offsetTop + 'px')
  }
  fitViewport()
  viewport.addEventListener('resize', fitViewport)
  viewport.addEventListener('scroll', fitViewport)
}

const container = document.getElementById('root')
if (container) {
  const Gate = window.__harborSession ? ({ children }: { children: React.ReactNode }) => children : LanGate
  if (window.__harborSession) {
    window.__harborSession.onTransport = (online) => {
      if (online) void sharedProtocolClient.connect({ reconnecting: true })
      else sharedProtocolClient.disconnect()
    }
    void sharedProtocolClient.connect()
  }
  createRoot(container).render(
    <StrictMode>
      <Gate onReset={resetClientStores}>
        <AgentInstallerContext.Provider value={AgentManagementDialog}>
          <AppShell plugins={plugins} />
        </AgentInstallerContext.Provider>
      </Gate>
    </StrictMode>
  )
}
