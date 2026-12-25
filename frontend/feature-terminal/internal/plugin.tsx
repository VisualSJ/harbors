import { useContext } from 'react'
import { TerminalIcon } from '../../design-system/index.js'
import { sessionView, SessionHostStatusContext } from '../../plugin-api/index.js'
import { terminalSection } from './TerminalSettings.js'

export const terminalPlugin = {
  id: 'harbor.terminal',
  requests: ['settings.open'] as const,
  settings: [terminalSection],
  label: 'nav.terminal' as const,
  panels: [
    sessionView({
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
          sessionId,
          visible,
          focused,
          connectionKey,
          reconnectEpoch
        }) {
          const resolveHostStatus = useContext(SessionHostStatusContext)
          const sessionStatus = resolveHostStatus(sessionId)
          return (
            <TerminalPane
              sessionId={sessionId}
              hostOffline={sessionStatus?.hostOffline}
              visible={visible}
              focused={focused}
              connectionKey={connectionKey}
              reconnectEpoch={reconnectEpoch}
            />
          )
        }
      }
    })
  ]
} as const
