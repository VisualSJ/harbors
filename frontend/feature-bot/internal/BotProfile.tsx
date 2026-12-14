import { useBotsStore } from '../../state-bots/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { BotSettings } from './BotSettings.js'

export function BotProfile({ target, tab, status }: SettingsPageProps) {
  const bot = useBotsStore(s => s.bots.find(b => b.botId === target))
  return bot && <BotSettings bot={bot} initialTab={tab === 'memory' || tab === 'soul' ? tab : 'profile'} status={status} />
}
