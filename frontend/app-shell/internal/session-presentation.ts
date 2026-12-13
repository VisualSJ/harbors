import { createContext } from 'react'
import type { AgentChatPaneProps } from '../../feature-agent-chat/index.js'

// Shell actions and captions are resolved for the bound session, never for the focused tab.
export const SessionPresentation = createContext<(id: string) => Partial<AgentChatPaneProps>>(() => ({}))
