export type {
  WorkbenchInspection,
  SettingAlias,
  SettingField,
  SettingSection,
  SettingTargetKind,
  SettingsContext,
  SettingsLocation,
  SettingsPageProps
} from './internal/settings.js'
export {
  settingsRoute, requestRoutes, topicOwners, validOpened, validWorkspaceEvent,
  type Method, type Topic, type Requests, type Events, type SettingsTarget, type WorkspaceTarget, type Opened
} from './internal/messages.js'
export {
  PageShellSlotsContext,
  SubpageLeaveContext,
  type SubpageLeave,
  PageSlotPortal,
  usePageShellSlots,
  type PageSessionOption,
  type OpenSessionOutcome,
  type OpenSessionUnavailableReason,
  type PageNavigationOpenOptions,
  type PageSelection,
  type PageShellSlots
} from './internal/page-slots.js'
export {
  BotExplorerAdapter,
  ComposerPerchAction,
  SessionHostStatusContext,
  SessionPresentation,
  WorkbenchPluginActionsContext,
  type BotContextMentionTarget,
  type ChatSessionPresentation,
  type CreateSideChatInput,
  type ShellBotEmptyStateContext,
  type ShellChromeWidget,
  type ShellComposerPerchContext,
  type ShellComposerPerchItem,
  type ShellHostOption,
  type ShellOverlay,
  type ShellOverlayContext,
  type ShellSessionDetailContext,
  type ShellSessionDetailSection,
  type SessionExplorerContext,
  type ResourceBranch,
  type SessionFeature,
  type ShellWidgetContext,
  type WorkbenchPluginAction
} from './internal/shell-slots.js'

export interface PeerHost {
  offline?: boolean
  id: string
  name: string
}
export * from './internal/explorer.js'
export { useCollectionOrder } from './internal/collection-order.js'
export { sessionView, type SessionViewProps } from './internal/session-view.js'
