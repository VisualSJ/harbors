import { liveView } from '../plugin-api/index.js'
import * as views from './release.js'
export { createBotPlugin } from './internal/plugin.js'
export { botConversationStatus } from './internal/status.js'
export type {
  WorkerMascotItem,
  WorkerMascotParentRef,
  WorkerMascotPerchProps
} from './internal/BotManagedPopover.js'

export const BotHeaderActions = liveView('bot', 'BotHeaderActions', views.BotHeaderActions)
export const WorkerMascotPerch = views.WorkerMascotPerch
export const CreateBotModal = liveView('bot', 'CreateBotModal', views.CreateBotModal)
export const NewBotConversationModal = liveView('bot', 'NewBotConversationModal', views.NewBotConversationModal)
export const RemoveBotModal = liveView('bot', 'RemoveBotModal', views.RemoveBotModal)
