export type { SettingField, SettingSection, SettingsPageProps } from './internal/settings.js'
export {
  settingsRoute, requestRoutes, topicOwners, validOpened, validWorkspaceEvent,
  type Method, type Topic, type Requests, type Events, type SettingsTarget, type WorkspaceTarget, type Opened
} from './internal/messages.js'
export { liveView, replaceViews, useReleaseState } from './internal/live.js'

export interface TaskHost {
  offline?: boolean
  id: string
  name: string
}
