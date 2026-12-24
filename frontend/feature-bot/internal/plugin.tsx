import { resolveDefaults } from '@harbor/contracts'
import { useContext, useEffect, useState, type ReactElement } from 'react'
import {
  BotIcon,
  CpuIcon,
  PinIcon,
  PinOffIcon,
  Select,
  useT,
  type DropdownMenuItemSpec
} from '../../design-system/index.js'
import {
  liveView,
  type SettingSection,
  type ShellBotEmptyStateContext,
  type ShellComposerPerchContext,
  type ShellOverlay,
  type ShellOverlayContext,
  type ShellSessionDetailSection,
  type ShellSidebarContext,
  type ShellSidebarSection
} from '../../plugin-api/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { DefaultsContext, useDefaults } from '../../state-settings/index.js'
import { BotEmptyState } from './BotEmptyState.js'
import { WorkerMascotPerch } from './BotManagedPopover.js'
import { CreateBotModal, NewBotConversationModal, RemoveBotModal } from './BotModals.js'
import { BotProfile } from './BotProfile.js'
import { BotRunPage } from './BotRunPage.js'
import { BotSidebarSection } from './BotSidebarSection.js'
import { WorkerDetails } from './WorkerDetails.js'
import './bot.css'

const group = { label: 'sidebar.bots', order: 20 } as const

const LiveBotProfile = liveView('bot', 'BotProfile', BotProfile)
const LiveBotSidebarSection = liveView('bot', 'BotSidebarSection', BotSidebarSection)
const LiveCreateBotModal = liveView('bot', 'CreateBotModal', CreateBotModal)
const LiveNewBotConversationModal = liveView(
  'bot',
  'NewBotConversationModal',
  NewBotConversationModal
)
const LiveRemoveBotModal = liveView('bot', 'RemoveBotModal', RemoveBotModal)

function readStoredPins(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : []
  } catch {
    return []
  }
}

function useBotSidebarOrder() {
  const t = useT()
  const storageKey = 'harbor.sidebar.bot.pins'
  const [pins, setPins] = useState(() => readStoredPins(storageKey))

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(pins))
    } catch {
      // Ignore storage failures
    }
  }, [pins])

  function sortRows(rows: ReactElement[]) {
    const rank = (row: ReactElement) => {
      const index = pins.indexOf(String(row.key))
      return index < 0 ? pins.length : index
    }
    return rows.sort((a, b) => rank(a) - rank(b))
  }

  function pinItem(id: string): DropdownMenuItemSpec {
    const pinned = pins.includes(id)
    const Icon = pinned ? PinOffIcon : PinIcon
    return {
      id: pinned ? 'unpin' : 'pin',
      label: t(pinned ? 'sidebar.unpin' : 'sidebar.pin'),
      icon: <Icon size={14} aria-hidden />,
      onSelect: () => setPins(pinned ? pins.filter((item) => item !== id) : [id, ...pins])
    }
  }

  return { sortRows, pinItem }
}

function BotSidebarSlot({ ctx }: { readonly ctx: ShellSidebarContext }) {
  const order = useBotSidebarOrder()
  return (
    <LiveBotSidebarSection
      bots={ctx.bots}
      hostLabel={ctx.hostLabel}
      hostBadge={ctx.hostBadge}
      sortRows={order.sortRows}
      pinItem={order.pinItem}
      selectedId={ctx.activeBotId}
      canCreateBot={Boolean(ctx.connectionKey) && ctx.connected}
      supportsStructured={ctx.supportsStructured}
      conversations={ctx.conversations}
      onAddBot={() => useBotsStore.getState().openCreateModal()}
      onSelectBot={ctx.onSelectBot}
      onChangeIcon={(bot, nextIcon) => {
        if (!ctx.canMutateHost(bot.botId)) return
        void useBotsStore.getState().updateBot({
          botId: bot.botId,
          name: bot.name,
          purpose: bot.purpose,
          icon: nextIcon
        })
      }}
      onNewChat={ctx.onNewBotChat}
      onOpenSettings={(bot) =>
        ctx.openSettings({ section: 'bot', target: bot.botId, tab: 'profile' })
      }
      onRemoveBot={(bot) => useBotsStore.getState().openRemoveModal(bot.botId)}
    />
  )
}

function BotOverlaysSlot({ ctx }: { readonly ctx: ShellOverlayContext }) {
  const t = useT()
  const createModalOpen = useBotsStore((s) => s.createModalOpen)
  const removeModalBotId = useBotsStore((s) => s.removeModalBotId)
  const conversationModalBotId = useBotsStore((s) => s.conversationModalBotId)
  const botError = useBotsStore((s) => s.error)
  const removeBot = useBotsStore((s) => s.removeBot)
  const closeCreateModal = useBotsStore((s) => s.closeCreateModal)
  const closeRemoveModal = useBotsStore((s) => s.closeRemoveModal)
  const closeConversationModal = useBotsStore((s) => s.closeConversationModal)

  const catalog = useAgentsStore((s) => s.catalog)
  const loadCatalog = useAgentsStore((s) => s.loadCatalog)
  const loadPlugins = useAgentsStore((s) => s.loadPlugins)

  const [creationHost, setCreationHost] = useState(ctx.defaultHost)
  useEffect(() => {
    if (!createModalOpen) return
    setCreationHost(ctx.defaultHost)
    void loadCatalog()
    void loadPlugins(ctx.defaultHost)
  }, [createModalOpen, ctx.defaultHost, loadCatalog, loadPlugins])

  const localDefaults = useContext(DefaultsContext)
  const remoteDefaults = useDefaults(
    createModalOpen && creationHost ? ctx.connectionKey : '',
    creationHost
  )
  const activeDefaults = creationHost ? remoteDefaults : localDefaults
  const launchRows = activeDefaults?.data?.rows ?? []
  const launchCatalog = creationHost ? remoteDefaults.catalog : catalog
  const structuredCatalog = launchCatalog.filter((entry) => entry.supportsStructured)
  const launchModels = activeDefaults?.data?.modelOptions

  const hostField = (
    <div className="hb-nodes-row">
      {t('botModal.hostLabel')}
      <Select
        ariaLabel={t('botModal.hostLabel')}
        value={creationHost || 'local'}
        onValueChange={(v) => {
          const nextHost = v === 'local' ? '' : v
          setCreationHost(nextHost)
          void loadPlugins(nextHost)
        }}
        options={[
          { value: 'local', label: ctx.localName },
          ...ctx.writableHosts.map((h) => ({ value: h.id, label: h.name })),
          ...(creationHost && !ctx.writableHosts.some((h) => h.id === creationHost)
            ? [{ value: creationHost, label: t('botModal.hostUnavailable'), disabled: true }]
            : [])
        ]}
      />
    </div>
  )

  const botToRemove = removeModalBotId
    ? ctx.bots.find((b) => b.botId === removeModalBotId) ?? null
    : null
  const extraChat = botToRemove ? ctx.conversations(botToRemove.botId)[0] : undefined
  const conversationTargetBot = conversationModalBotId
    ? ctx.bots.find((b) => b.botId === conversationModalBotId)
    : undefined

  return (
    <>
      <LiveCreateBotModal
        models={launchModels}
        host={creationHost}
        hostField={hostField}
        open={createModalOpen}
        preferred={resolveDefaults(launchRows, {}).agent}
        structuredCatalog={structuredCatalog}
        onClose={closeCreateModal}
        onCreated={(created) => {
          ctx.onSelectBot(created.botId)
          closeCreateModal()
        }}
      />

      <LiveRemoveBotModal
        bot={
          botToRemove
            ? {
                ...botToRemove,
                name: `${botToRemove.name} · ${ctx.hostLabel(botToRemove.botId)}`
              }
            : null
        }
        extraChat={extraChat}
        error={botError}
        onClose={closeRemoveModal}
        onConfirm={async () => {
          if (!botToRemove) return
          const ok = await removeBot(botToRemove.botId)
          if (ok) closeRemoveModal()
        }}
        onInspectSession={ctx.onInspectSession}
      />

      {conversationTargetBot && (
        <LiveNewBotConversationModal
          key={conversationTargetBot.botId}
          bot={{
            ...conversationTargetBot,
            name: `${conversationTargetBot.name} · ${ctx.hostLabel(conversationTargetBot.botId)}`
          }}
          error={botError}
          onClose={closeConversationModal}
          onCreated={(botId, _sessionId, session) => {
            closeConversationModal()
            ctx.onBotSessionCreated(botId, session)
          }}
        />
      )}
    </>
  )
}

export const botPlugin = {
  id: 'harbor.bot',
  requests: ['settings.open'] as const,
  label: 'sidebar.bots' as const,
  panels: [],
  settings: [
    {
      id: 'bot',
      group: 'runtime',
      label: 'bot.settings',
      target: 'bot',
      aliases: [{ id: 'bot-notes', tab: 'memory' }],
      navigation: {
        group,
        order: 10,
        icon: BotIcon,
        tabs: [
          { tab: 'profile', label: 'bot.profile' },
          { tab: 'soul', label: 'bot.persona' },
          { tab: 'memory', label: 'bot.memoryButton' }
        ]
      },
      Page: LiveBotProfile,
      keywords: 'persona soul memory notes evolution 人格 记忆 资料 笔记'
    },
    {
      id: 'bot-run',
      group: 'runtime',
      label: 'prefs.botRun',
      target: 'bot',
      navigation: { label: 'prefs.botRunLabel', group, order: 30, icon: CpuIcon },
      keywords: 'model reasoning effort permission safety default Agent Bot 模型 推理 思考 权限 默认',
      Page: BotRunPage
    }
  ] satisfies SettingSection[],
  sidebar: [
    {
      id: 'bot.sidebar',
      order: 10,
      render: (ctx) => <BotSidebarSlot ctx={ctx} />
    }
  ] satisfies ShellSidebarSection[],
  overlays: [
    {
      id: 'bot.modals',
      render: (ctx) => <BotOverlaysSlot ctx={ctx} />
    }
  ] satisfies ShellOverlay[],
  sessionDetails: [
    {
      id: 'bot.worker-details',
      order: 10,
      render: ({ session, parentSessionId, canMutate, onOpen }) =>
        session.createdByBotId || session.delegatedFrom ? (
          <WorkerDetails
            session={session}
            parentSessionId={parentSessionId}
            canMutate={canMutate}
            onOpen={onOpen}
          />
        ) : null
    }
  ] satisfies ShellSessionDetailSection[],
  renderComposerPerch: (ctx: ShellComposerPerchContext) => <WorkerMascotPerch {...ctx} />,
  renderBotEmptyState: (ctx: ShellBotEmptyStateContext) => <BotEmptyState {...ctx} />
} as const
