import type { ComponentType } from 'react'
import type { I18nKey } from '../../design-system/index.js'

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
  status: (dirty: boolean, busy: boolean) => void
}
export interface SettingSection {
  id: string
  label: I18nKey
  group: 'device' | 'runtime' | 'service'
  keywords?: string
  target?: 'workspace' | 'bot'
  localOnly?: boolean
  offline?: boolean
  Page?: ComponentType<SettingsPageProps>
  useFields?: () => SettingField[]
}
