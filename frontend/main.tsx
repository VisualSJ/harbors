import * as agents from './state-agents/index.js'
import * as bots from './state-bots/index.js'
import * as connection from './state-connection/index.js'
import * as terminals from './state-terminals/index.js'
import * as workspaces from './state-workspaces/index.js'

import { sessionView } from './plugin-api/index.js'
import { StrictMode, useContext, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { agentPlugin, usagePlugin } from './feature-agent/index.js'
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
import { isLanClient, clientDiagnostics, sharedProtocolClient } from './protocol-client/index.js'
import { taskPlugin } from './feature-task/index.js'

function resetClientStores() {
  agents.useAgentsStore.getState().reset()
  bots.useBotsStore.getState().reset()
  terminals.useTerminalsStore.getState().reset()
  workspaces.useWorkspacesStore.getState().reset()
}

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
    localOnly: !isLanClient(),
    inspect: !isLanClient(),
    panels: [
      {
        id: 'developer.viewer',
        kind: 'workbench',
        commandId: 'developer.open',
        menu: { id: 'developer.tools', label: 'dev.title', icon: <CpuIcon size={15} aria-hidden /> },
        load: async () => {
          const { DeveloperTools } = await import('./feature-developer/index.js')
          return function DeveloperPanel({ visible, inspect, connectionKey }) {
            const hosts = connection.useWritableHostOptions()
            const connected = connection.useConnectionSnapshot().state === 'connected'
            const [host, setHost] = useState('')
            const offline = Boolean(host && !hosts.some((item) => item.id === host))
            return (
              <DeveloperTools
                key={host}
                visible={visible && !offline}
                connected={connected}
                inspect={inspect}
                connectionKey={connectionKey}
                host={host}
                hosts={hosts}
                offline={offline}
                onHostChange={setHost}
                readClient={(after) => clientDiagnostics.read({ after, limit: 500 })}
                readServer={(after, signal) =>
                  sharedProtocolClient.callHost<DiagnosticsSnapshot>(
                    host,
                    RPC_METHOD.DIAGNOSTICS_READ,
                    { after, limit: 500 },
                    5000,
                    { signal }
                  )
                }
              />
            )
          }
        }
      }
    ]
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
  createRoot(container).render(
    <StrictMode>
      <LanGate onReset={resetClientStores}>
        <AppShell plugins={plugins} />
      </LanGate>
    </StrictMode>
  )
}
