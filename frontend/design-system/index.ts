import './internal/tokens.css'
import './internal/primitives.css'
import './internal/materials.css'

export { Button, type ButtonProps, type ButtonVariant, type ButtonSize } from './internal/Button.js'
export {
  Badge,
  HOST_TONE_COUNT,
  HostLabel,
  allocateHostTones,
  hashHostTone,
  resolveHostTone,
  type BadgeProps,
  type BadgeVariant,
  type HostBadgeMeta,
  type HostLabelProps,
  type HostTone
} from './internal/Badge.js'
export {
  StatusDot,
  StatusIcon,
  type StatusDotProps,
  type StatusDotTone,
  type StatusIconProps
} from './internal/StatusDot.js'
export {
  SessionKindIcon,
  type SessionKind,
  type SessionKindIconProps
} from './internal/SessionKindIcon.js'
export {
  Panel,
  PanelHeaderSlotContext,
  type PanelHeaderSlot,
  type PanelProps
} from './internal/Panel.js'
export { SplitPane, type SplitPaneProps } from './internal/SplitPane.js'
export { ThemeToggle, type ThemeToggleProps } from './internal/ThemeToggle.js'
export { LocaleToggle, type LocaleToggleProps } from './internal/LocaleToggle.js'
export {
  EN_MESSAGES,
  MESSAGES,
  ZH_MESSAGES,
  formatMessage,
  formatRelativeTime,
  getLocale,
  initLocale,
  setLocale,
  subscribeLocale,
  t,
  toggleLocale,
  useHarborLocale,
  useI18n,
  useT,
  type HarborLocale,
  type I18nKey,
  type I18nParams,
  type TranslatorFn
} from './internal/i18n.js'
export {
  Modal,
  ConfirmDialog,
  getModalClassName,
  type ModalProps,
  type ModalSize,
  type ModalSurface
} from './internal/Modal.js'
export {
  Field,
  Input,
  Textarea,
  type FieldProps,
  type InputProps,
  type TextareaProps
} from './internal/FormControls.js'
export {
  Select,
  getSelectTriggerClassName,
  type SelectProps,
  type SelectOptionItem,
  type SelectVariant,
  type SelectTone
} from './internal/Select.js'
export {
  Tooltip,
  TooltipProvider,
  type TooltipProps,
  type TooltipProviderProps
} from './internal/Tooltip.js'
export {
  DropdownMenu,
  Popover,
  type DropdownMenuProps,
  type DropdownMenuItemSpec,
  type PopoverProps
} from './internal/Overlays.js'
export {
  claimOverlayFrameForNavigation,
  consumeOverlayPopstate,
  hasActiveOverlays,
  resetOverlayHistoryForTest,
  useOverlayHistory
} from './internal/overlay-history.js'
export * from './internal/Icons.js'
export {
  SCOPE_ICONS,
  SCOPE_ICON_KEYS,
  ScopeIcon,
  ScopeIconPicker,
  resolveScopeIconKey,
  type ScopeIconKey,
  type ScopeIconPickerProps,
  type ScopeIconProps
} from './internal/ScopeIcon.js'
export {
  Banner,
  getBannerRole,
  type BannerProps,
  type BannerVariant,
  type BannerLayout
} from './internal/Banner.js'
export {
  SegmentedControl,
  getNextSegmentedValue,
  type SegmentedControlProps,
  type SegmentedControlSize,
  type SegmentedOption
} from './internal/SegmentedControl.js'
export { EmptyState, type EmptyStateProps } from './internal/EmptyState.js'
export {
  CopyButton,
  resolveCopyButtonLabel,
  type CopyButtonProps
} from './internal/CopyButton.js'
export {
  Disclosure,
  type DisclosureProps,
  type DisclosureVariant
} from './internal/Disclosure.js'
export {
  getTerminalTheme,
  getTheme,
  initTheme,
  setTheme,
  subscribeTheme,
  syncThemeColorMeta,
  toggleTheme,
  useHarborTheme,
  type HarborTheme
} from './internal/theme.js'
export { HistoryPager, PastApprovals } from './internal/HistoryPager.js'

export { PluginBoundary, type PluginBoundaryProps } from './internal/PluginBoundary.js'
export {
  STALE_CHUNK_RELOAD_COOLDOWN_MS,
  acquireUnloadProtection,
  hasActiveUnloadProtection,
  installVitePreloadErrorRecovery,
  isDynamicChunkLoadError,
  reloadCurrentPage,
  resetChunkReloadStateForTest,
  setChunkReloadHandlerForTest,
  tryAutoReloadForStaleChunk
} from './internal/chunk-reload.js'
export { ColumnResize } from './internal/ColumnResize.js'
