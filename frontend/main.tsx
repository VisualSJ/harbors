import * as agents from './state-agents/index.js'
import * as bots from './state-bots/index.js'
import * as settingsState from './state-settings/index.js'
import * as tasks from './state-tasks/index.js'
import * as terminals from './state-terminals/index.js'
import * as workspaces from './state-workspaces/index.js'
import * as agentUi from './agent-ui/index.js'

import { startReleases, ReleaseSettings } from './plugin-runtime/index.js'
import { liveView } from './plugin-api/index.js'
import { StrictMode, useContext, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { agentPlugin } from './feature-agent/index.js'
import { botPlugin } from './feature-bot/index.js'
import { settingsPlugin } from './feature-settings/index.js'
import { terminalPlugin } from './feature-terminal/index.js'
import {
  nodesPlugin,
  AppShell,
  ManagementHosts,
  LanGate,
  SessionPresentation,
  type ShellPlugin
} from './app-shell/index.js'
import {
  Select,
  useT,
  CpuIcon,
  BotIcon,
  initLocale,
  initTheme
} from './design-system/index.js'
import { RPC_METHOD, type DiagnosticsSnapshot, type PluginStatus } from '@harbor/contracts'
import { isLanClient, clientDiagnostics, sharedProtocolClient } from './protocol-client/index.js'
import { taskPlugin } from './feature-task/index.js'

function ManagementTarget({ children }: { children: (host: string) => ReactNode }) {
  const hosts = useContext(ManagementHosts)
  const [host, setHost] = useState('')
  const t = useT()
  const offline = !!host && !hosts.some(item => item.id === host)
  return <>
    <Select ariaLabel={t('prefs.targetHost')} value={host || 'local'}
      options={[...hosts.map(item => ({ value: item.id || 'local', label: item.name })),
        ...(offline ? [{ value: host, label: t('prefs.offline'), disabled: true }] : [])]}
      onValueChange={key => setHost(key === 'local' ? '' : key)} />
    {offline ? <p>{t('prefs.offline')}</p> : children(host)}
  </>
}

async function manageRelease(host: string, params: Record<string, unknown>) {
  const result = await sharedProtocolClient.callHost<PluginStatus[]>(host, RPC_METHOD.DAEMON_PLUGINS, params)
  if (!result.ok) throw Error(result.error.message)
  return result.value
}

const localReleases = startReleases({
  'agent-ui': agentUi,
  'state-agents': agents,
  'state-bots': bots,
  'state-settings': settingsState,
  'state-tasks': tasks,
  'state-terminals': terminals,
  'state-workspaces': workspaces
})
const plugins: readonly ShellPlugin[] = [
  {
    id: 'harbor.releases', label: 'plugins.title', required: true, panels: [],
    settings: [{ id: 'releases', label: 'plugins.title', group: 'service',
      navigation: { group: { label: 'prefs.advanced', order: 50 }, order: 20 }, Page: () => (
        <ManagementTarget>{host => <ReleaseSettings key={host} host={host}
          manage={host || !localReleases ? manageRelease : undefined} />}</ManagementTarget>
      ) }]
  },
  settingsPlugin,
  nodesPlugin,
  botPlugin,
  taskPlugin,
  agentPlugin,
  {
    id: 'harbor.chat', label: 'nav.agentChat',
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
  terminalPlugin,
  {
    id: 'harbor.developer', label: 'dev.title', localOnly: !isLanClient(), inspect: !isLanClient(),
    panels: [{
      id: 'developer.viewer', kind: 'workbench', commandId: 'developer.open',
      menu: { id: 'developer.tools', label: 'dev.title', icon: <CpuIcon size={15} aria-hidden /> },
      load: async () => {
        const { DeveloperTools } = await import('./feature-developer/index.js')
        return ({ visible, inspect, connectionKey }) => (
          <ManagementTarget>{host => <DeveloperTools key={host} visible={visible}
            inspect={inspect} connectionKey={connectionKey}
            readClient={after => clientDiagnostics.read({ after, limit: 500 })}
            readServer={(after, signal) => sharedProtocolClient.callHost<DiagnosticsSnapshot>(
              host, RPC_METHOD.DIAGNOSTICS_READ, { after, limit: 500 }, 5000, { signal }
            )} />}</ManagementTarget>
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
  createRoot(container).render(
    <StrictMode>
      <LanGate>
        <AppShell plugins={plugins} />
      </LanGate>
    </StrictMode>
  )
}
