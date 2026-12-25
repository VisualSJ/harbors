import type { ComponentType, ReactNode } from 'react'
import type { I18nKey } from '../../design-system/index.js'

export interface SessionViewProps {
  readonly sessionId: string
  readonly visible: boolean
  readonly focused: boolean
  readonly connectionKey: string
  readonly reconnectEpoch?: number
}

// Adapt object-oriented views to the existing panel lifecycle, command routing
// and persisted IDs. Only the workbench creates and focuses panel instances.
export function sessionView(definition: {
  readonly id: string
  readonly kind: 'structured' | 'pty'
  readonly commandId: string
  readonly menu: { readonly id: string; readonly label: I18nKey; readonly icon?: ReactNode }
  readonly load: () => Promise<ComponentType<SessionViewProps>>
}) {
  return {
    ...definition,
    async load() {
      const View = await definition.load()
      return function SessionView({ resource, visible, focused, connectionKey, reconnectEpoch }:
        Omit<SessionViewProps, 'sessionId'> & { resource: { sessionId?: string } }) {
        if (!resource.sessionId) return null
        return <View sessionId={resource.sessionId} visible={visible} focused={focused}
          connectionKey={connectionKey} reconnectEpoch={reconnectEpoch} />
      }
    }
  }
}
