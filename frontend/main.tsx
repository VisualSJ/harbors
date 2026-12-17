import * as agents from './state-agents/index.js'
import * as bots from './state-bots/index.js'
import * as tasks from './state-tasks/index.js'
import * as workspaces from './state-workspaces/index.js'
import * as agentUi from './agent-ui/index.js'

import { startReleases, ReleaseSettings } from './plugin-runtime/index.js'
import { liveView } from './plugin-api/index.js'
import { StrictMode, useContext } from 'react'
import { createRoot } from 'react-dom/client'
import { settingsPlugin, terminalSection, RunPage, MemoryPage } from './feature-settings/index.js'
import { botPlugin, nodesPlugin, AppShell, LanGate, SessionPresentation, type ShellPlugin } from './app-shell/index.js'
import { FolderIcon, CpuIcon, DiffIcon, BotIcon, TerminalIcon, initLocale, initTheme } from './design-system/index.js'
import { RPC_METHOD } from '@harbor/contracts'
import { clientDiagnostics, sharedProtocolClient } from './protocol-client/index.js'
import { taskPlugin } from './feature-task/index.js'

const localReleases = startReleases({
  'agent-ui': agentUi, 'state-agents': agents, 'state-bots': bots, 'state-tasks': tasks, 'state-workspaces': workspaces
})
const plugins: readonly ShellPlugin[] = [
  ...(localReleases ? [{
    id: 'harbor.releases', label: 'plugins.title', required: true, panels: [],
    settings: [{ id: 'releases', label: 'plugins.title', group: 'service', localOnly: true,
      navigation: { group: { label: 'prefs.advanced', order: 50 }, order: 20 }, Page: ReleaseSettings }]
  } as const] : []),
  settingsPlugin, nodesPlugin, botPlugin, taskPlugin,
  {
    id: 'harbor.agent-defaults', label: 'prefs.global', required: true, panels: [],
    settings: [{ id: 'global', group: 'runtime', label: 'prefs.global',
      navigation: { group: { label: 'prefs.general', order: 10 }, order: 20, icon: CpuIcon },
      Page: props => <RunPage {...props} scope="global" /> }]
  },
  {
    id: 'harbor.projects', label: 'sidebar.projects', required: true, panels: [],
    settings: [
      { id: 'project', group: 'runtime', label: 'prefs.project', target: 'workspace', primary: true,
        navigation: { label: 'prefs.projectLabel', group: { label: 'sidebar.projects', order: 30 }, order: 10, icon: FolderIcon },
        Page: props => <RunPage {...props} scope="workspace" /> },
      { id: 'project-memory', group: 'runtime', label: 'memory.project', target: 'workspace',
        navigation: { group: { label: 'sidebar.projects', order: 30 }, order: 20, icon: FolderIcon },
        visible: ctx => !ctx.remote || ctx.multiHost, Page: MemoryPage }
    ]
  },
  {
    id: 'harbor.chat', label: 'nav.agentChat', requests: ['diff.open'],
    panels: [{
      id: 'chat.viewer', kind: 'structured', commandId: 'chat.open',
      menu: { id: 'chat.sessions', label: 'nav.agentChat', icon: <BotIcon size={15} aria-hidden /> },
      load: async () => {
        const AgentChatPane = liveView('chat', 'AgentChatPane', (await import('./feature-agent-chat/index.js')).AgentChatPane)
        return function Chat({ resource, visible, focused }) {
          const presentation = useContext(SessionPresentation)
          const session = presentation(resource.sessionId!)
          return <AgentChatPane {...session} sessionId={resource.sessionId!}
            visible={visible} focused={focused} />
        }
      }
    }]
  },
  {
    id: 'harbor.terminal', requests: ['settings.open'], settings: [terminalSection], label: 'nav.terminal',
    panels: [{
      id: 'terminal.viewer', kind: 'pty', commandId: 'terminal.open',
      menu: { id: 'terminal.sessions', label: 'nav.terminal', icon: <TerminalIcon size={15} aria-hidden /> },
      load: async () => {
        const { TerminalPane } = await import('./feature-terminal/index.js')
        return ({ resource, visible, focused, connectionKey }) =>
          <TerminalPane sessionId={resource.sessionId!} visible={visible} focused={focused} connectionKey={connectionKey} />
      }
    }]
  },
  {
    id: 'harbor.diff', label: 'diff.title',
    publishes: ['diff.opened'], allowedCallers: { 'diff.open': ['harbor.chat'] },
    handlers: {
      'diff.open': async ({ workspaceId }, { open, publish }) => {
        const instanceId = await open('diff.open', { workspaceId })
        publish('diff.opened', { workspaceId, instanceId })
        return { instanceId }
      }
    },
    panels: [{
      id: 'diff.viewer', kind: 'workspace', commandId: 'diff.open',
      menu: { id: 'diff.workspace', label: 'diff.title', icon: <DiffIcon size={15} aria-hidden /> },
      load: async () => {
        const DiffViewerPane = liveView('diff', 'DiffViewerPane', (await import('./feature-diff/index.js')).DiffViewerPane)
        return ({ resource, trace }) => <DiffViewerPane workspaceId={resource.workspaceId} trace={trace} />
      }
    }]
  },
  {
    id: 'harbor.developer', label: 'dev.title', localOnly: true, inspect: true,
    panels: [{
      id: 'developer.viewer', kind: 'workbench', commandId: 'developer.open',
      menu: { id: 'developer.tools', label: 'dev.title', icon: <CpuIcon size={15} aria-hidden /> },
      load: async () => {
        const { DeveloperTools } = await import('./feature-developer/index.js')
        return ({ visible, inspect, connectionKey }) => inspect
          ? <DeveloperTools visible={visible} inspect={inspect} connectionKey={connectionKey}
              readClient={after => clientDiagnostics.read({ after, limit: 500 })}
              readServer={(after, signal) => sharedProtocolClient.request(
                RPC_METHOD.DIAGNOSTICS_READ, { after, limit: 500 }, { signal, timeoutMs: 5000 }
              )} />
          : null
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
  createRoot(container).render(
    <StrictMode>
      <LanGate>
        <AppShell plugins={plugins} />
      </LanGate>
    </StrictMode>
  )
}
