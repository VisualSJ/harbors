import { liveView } from '../plugin-api/index.js'
import * as views from './release.js'

export { botPlugin } from './internal/plugin.js'
export { BotEmptyState, type BotEmptyStateProps } from './internal/BotEmptyState.js'
export { BotRunPage } from './internal/BotRunPage.js'
export { BotSettings, type BotTab } from './internal/BotSettings.js'
export { MemoryPage } from './internal/MemoryPage.js'
export { WorkerDetails, type WorkerDetailsProps } from './internal/WorkerDetails.js'
export { botConversationStatus } from './internal/status.js'
export type {
  WorkerMascotItem,
  WorkerMascotParentRef,
  WorkerMascotPerchProps
} from './internal/BotManagedPopover.js'

export const BotHeaderActions = liveView('bot', 'BotHeaderActions', views.BotHeaderActions)
export const WorkerMascotPerch = views.WorkerMascotPerch
export const CreateBotModal = liveView('bot', 'CreateBotModal', views.CreateBotModal)
export const NewBotConversationModal = liveView(
  'bot',
  'NewBotConversationModal',
  views.NewBotConversationModal
)
export const RemoveBotModal = liveView('bot', 'RemoveBotModal', views.RemoveBotModal)
