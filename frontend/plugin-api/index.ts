export type {
  SettingAlias,
  SettingField,
  SettingSection,
  SettingTargetKind,
  SettingsLocation,
  SettingsPageProps
} from './internal/settings.js'
export {
  settingsRoute, requestRoutes, topicOwners, validOpened, validWorkspaceEvent,
  type Method, type Topic, type Requests, type Events, type SettingsTarget, type WorkspaceTarget, type Opened
} from './internal/messages.js'
export { liveView, replaceViews, useReleaseState } from './internal/live.js'
export {
  PageShellSlotsContext,
  PageSlotPortal,
  usePageShellSlots,
  type OpenSessionOutcome,
  type OpenSessionUnavailableReason,
  type PageNavigationOpenOptions,
  type PageSelection,
  type PageShellSlots
} from './internal/page-slots.js'

export interface PeerHost {
  offline?: boolean
  id: string
  name: string
}
