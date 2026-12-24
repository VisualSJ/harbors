import { useContext } from 'react'
import { TerminalIcon } from '../../design-system/index.js'
import { SessionHostStatusContext } from '../../plugin-api/index.js'
import { terminalSection } from './TerminalSettings.js'

interface TerminalPanelProps {
  readonly resource: { readonly sessionId?: string }
  readonly visible: boolean
  readonly focused: boolean
  readonly connectionKey: string
  readonly reconnectEpoch?: number
}

export const terminalPlugin = {
  id: 'harbor.terminal',
  requests: ['settings.open'] as const,
  settings: [terminalSection],
  label: 'nav.terminal' as const,
  panels: [
    {
      id: 'terminal.viewer',
      kind: 'pty' as const,
      commandId: 'terminal.open',
      menu: {
        id: 'terminal.sessions',
        label: 'nav.terminal' as const,
        icon: <TerminalIcon size={15} aria-hidden />
      },
      load: async () => {
        const { TerminalPane } = await import('./TerminalPane.js')
        return function TerminalPanel({
          resource,
          visible,
          focused,
          connectionKey,
          reconnectEpoch
        }: TerminalPanelProps) {
          const resolveHostStatus = useContext(SessionHostStatusContext)
          const sessionStatus = resource.sessionId ? resolveHostStatus(resource.sessionId) : undefined
          return (
            <TerminalPane
              sessionId={resource.sessionId ?? null}
              hostOffline={sessionStatus?.hostOffline}
              visible={visible}
              focused={focused}
              connectionKey={connectionKey}
              reconnectEpoch={reconnectEpoch}
            />
          )
        }
      }
    }
  ]
} as const
