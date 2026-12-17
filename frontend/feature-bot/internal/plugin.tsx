import { liveView } from '../../plugin-api/index.js'
import type { ComponentType } from 'react'
import type { DefaultScope } from '@harbor/contracts'
import type { SettingSection, SettingsPageProps } from '../../plugin-api/index.js'
import { BotIcon, CpuIcon, LayersIcon } from '../../design-system/index.js'
import { BotProfile } from './BotProfile.js'
import { BotSidebarSection } from './BotSidebarSection.js'

const group = { label: 'sidebar.bots', order: 20 } as const

export function createBotPlugin(
  RunPage: ComponentType<SettingsPageProps & { scope: DefaultScope }>,
  MemoryPage: ComponentType<SettingsPageProps & { bot?: boolean }>
) {
  return {
    id: 'harbor.bot', requests: ['settings.open'], label: 'sidebar.bots', panels: [],
    settings: [
      { id: 'bot', group: 'runtime', label: 'bot.settings', target: 'bot',
        navigation: { group, order: 10, icon: BotIcon, tabs: [
          { tab: 'profile', label: 'bot.profile' },
          { tab: 'soul', label: 'bot.persona' },
          { tab: 'memory', label: 'bot.memoryButton' }
        ] },
        Page: liveView('bot', 'BotProfile', BotProfile), keywords: 'persona soul memory 人格 记忆 资料' },
      { id: 'bot-notes', group: 'runtime', label: 'memory.bot', target: 'bot',
        navigation: { group, order: 20, icon: BotIcon }, visible: ctx => !ctx.remote || ctx.multiHost,
        Page: props => <MemoryPage {...props} bot /> },
      { id: 'bot-run', group: 'runtime', label: 'prefs.botRun', target: 'bot', primary: true,
        navigation: { label: 'prefs.botRunLabel', group, order: 30, icon: CpuIcon }, Page: props => <RunPage {...props} scope="bot" /> },
      { id: 'worker', group: 'runtime', label: 'prefs.worker', target: 'bot',
        navigation: { label: 'prefs.workerLabel', group, order: 40, icon: LayersIcon }, Page: props => <RunPage {...props} scope="worker" /> }
    ] satisfies SettingSection[],
    Sidebar: liveView('bot', 'BotSidebarSection', BotSidebarSection)
  } as const
}
