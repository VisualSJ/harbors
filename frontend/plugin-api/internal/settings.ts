import type { ComponentType } from 'react'
import type { I18nKey } from '../../design-system/index.js'

export type SettingTargetKind = 'bot' | 'host' | (string & {})

export type SettingAlias = string | { readonly id: string; readonly tab?: string }

export interface SettingsLocation {
  readonly section: string
  readonly target?: string
  readonly tab?: string
  readonly browse?: boolean
}

export type SettingField = {
  key: string
  label: I18nKey
  type: 'text' | 'number' | 'boolean' | 'select'
  min?: number
  max?: number
  choices?: readonly { label: string; value: string }[]
  value: string | number | boolean
  change: (value: string) => void
}
export interface WorkbenchInspection {
  readonly plugins: readonly { readonly id: string; readonly subscriptions: number }[]
  readonly panels: readonly {
    readonly id: string; readonly pluginId: string; readonly visible: boolean; readonly subscriptions: number
  }[]
}

export interface SettingsPageProps {
  readonly active?: boolean
  readonly inspect?: () => WorkbenchInspection
  target: string
  tab?: string
  close: () => void
  status: (dirty: boolean, busy: boolean, dirtyTabs?: readonly string[]) => void
  onSelectTab?: (tab: string) => void
}
export interface SettingsContext {
  readonly remote: boolean
}
export interface SettingSection {
  readonly inspect?: () => WorkbenchInspection
  id: string
  label: I18nKey
  group: 'device' | 'runtime' | 'service'
  keywords?: string
  aliases?: readonly SettingAlias[]
  target?: SettingTargetKind
  navigation?: {
    group: { label: I18nKey; order: number }
    order: number
    label?: I18nKey
    icon?: ComponentType<{ size: number }>
    tabs?: readonly { tab: string; label: I18nKey }[]
  }
  visible?: (context: SettingsContext) => boolean
  offline?: boolean
  Page?: ComponentType<SettingsPageProps>
  useFields?: () => SettingField[]
}
