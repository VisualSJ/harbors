import { liveView } from '../../plugin-api/index.js'
import type { ComponentType } from 'react'
import type { DefaultScope } from '@harbor/contracts'
import type { SettingSection, SettingsPageProps } from '../../plugin-api/index.js'
import { BotProfile } from './BotProfile.js'
import { BotSidebarSection } from './BotSidebarSection.js'

export function createBotPlugin(RunPage: ComponentType<SettingsPageProps & { scope: DefaultScope }>) {
  return {
    id: 'harbor.bot', requests: ['settings.open'], label: 'sidebar.bots', panels: [],
    settings: [
      { id: 'bot', group: 'runtime', label: 'bot.settings', target: 'bot', Page: liveView('bot', 'BotProfile', BotProfile), keywords: 'persona soul memory 人格 记忆 资料' },
      { id: 'bot-run', group: 'runtime', label: 'prefs.botRun', target: 'bot', Page: props => <RunPage {...props} scope="bot" /> },
      { id: 'worker', group: 'runtime', label: 'prefs.worker', target: 'bot', Page: props => <RunPage {...props} scope="worker" /> }
    ] satisfies SettingSection[],
    Sidebar: liveView('bot', 'BotSidebarSection', BotSidebarSection)
  } as const
}
