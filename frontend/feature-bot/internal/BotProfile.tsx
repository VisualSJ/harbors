import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { SettingsResources } from '../../state-settings/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { BotSettings } from './BotSettings.js'
import { MemoryPage } from './MemoryPage.js'

export function BotProfile({ target, tab, close, status }: SettingsPageProps) {
  const local = useBotsStore((s) => s.bots)
  const bot = (useContext(SettingsResources)?.bots ?? local).find((b) => b.botId === target)
  const isMemoryTab = tab === 'memory'
  const [visitedMemoryTarget, setVisitedMemoryTarget] = useState<string | null>(
    isMemoryTab ? target : null
  )

  useEffect(() => {
    if (isMemoryTab) {
      setVisitedMemoryTarget(target)
    }
  }, [isMemoryTab, target])

  const profileFlagRef = useRef<{ busy: boolean; tabs: readonly string[] }>({
    busy: false,
    tabs: []
  })
  const memoryFlagRef = useRef<{ dirty: boolean; busy: boolean }>({
    dirty: false,
    busy: false
  })

  const publishStatus = useCallback(() => {
    const dirtyTabs = [
      ...profileFlagRef.current.tabs,
      ...(memoryFlagRef.current.dirty ? ['memory'] : [])
    ]
    status(
      dirtyTabs.length > 0,
      profileFlagRef.current.busy || memoryFlagRef.current.busy,
      dirtyTabs
    )
  }, [status])

  useEffect(() => {
    profileFlagRef.current = { busy: false, tabs: [] }
    memoryFlagRef.current = { dirty: false, busy: false }
  }, [target])

  const handleProfileStatus = useCallback(
    (dirty: boolean, busy: boolean, dirtyTabs?: readonly string[]) => {
      profileFlagRef.current = {
        busy,
        tabs: dirty ? (dirtyTabs ?? ['profile']) : []
      }
      publishStatus()
    },
    [publishStatus]
  )

  const handleMemoryStatus = useCallback(
    (dirty: boolean, busy: boolean) => {
      memoryFlagRef.current = { dirty, busy }
      publishStatus()
    },
    [publishStatus]
  )

  if (!bot) return null
  const showMemory = isMemoryTab || visitedMemoryTarget === target

  return (
    <>
      <BotSettings
        key={bot.botId}
        bot={bot}
        initialTab={tab === 'soul' ? 'soul' : 'profile'}
        hidden={isMemoryTab}
        status={handleProfileStatus}
      />
      {showMemory && (
        <MemoryPage
          key={`memory:${bot.botId}`}
          target={bot.botId}
          tab="memory"
          close={close}
          hidden={!isMemoryTab}
          status={handleMemoryStatus}
        />
      )}
    </>
  )
}
