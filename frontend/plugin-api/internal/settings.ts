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
export interface SettingsPageProps {
  target: string
  tab?: string
  close: () => void
  status: (dirty: boolean, busy: boolean, dirtyTabs?: readonly string[]) => void
  onSelectTab?: (tab: string) => void
}
export interface SettingsContext {
  remote: boolean
  multiHost: boolean
  canManageLan: boolean
  hasPluginActions?: boolean
}
export interface SettingSection {
  id: string
  label: I18nKey
  group: 'device' | 'runtime' | 'service'
  keywords?: string
  aliases?: readonly SettingAlias[]
  target?: SettingTargetKind
  primary?: boolean
  navigation?: {
    group: { label: I18nKey; order: number }
    order: number
    label?: I18nKey
    icon?: ComponentType<{ size: number }>
    tabs?: readonly { tab: string; label: I18nKey }[]
  }
  visible?: (context: SettingsContext) => boolean
  localOnly?: boolean
  offline?: boolean
  Page?: ComponentType<SettingsPageProps>
  useFields?: () => SettingField[]
}
