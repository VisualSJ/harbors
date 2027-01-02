import { AllSessionsEntry, AllSessionsPage } from './AllSessions.js'
import { createPortal } from 'react-dom'
import { useContext, useEffect, useState } from 'react'
import {
  BotIcon,
  useT
} from '../../design-system/index.js'
import {
  BotExplorerAdapter,
  useCollectionOrder,
  type ShellBotEmptyStateContext,
  type ShellComposerPerchContext,
  type ShellOverlay,
  type ShellOverlayContext,
  type ShellSessionDetailSection,
  type SessionExplorerContext,
  type SessionFeature
} from '../../plugin-api/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { DefaultsContext, useDefaults } from '../../state-settings/index.js'
import { BotEmptyState } from './BotEmptyState.js'
import { WorkerMascotPerch } from './BotManagedPopover.js'
import { CreateBotModal, NewBotConversationModal, RemoveBotModal } from './BotModals.js'
import { BotSidebarSection } from './BotSidebarSection.js'
import { WorkerDetails } from './WorkerDetails.js'
import './bot.css'

function BotExplorer({ ctx, select }: { ctx: SessionExplorerContext; select: (id: string) => void }) {
  const adapter = useContext(BotExplorerAdapter)!
  const order = useCollectionOrder('bot')
  return (
    <BotSidebarSection
      branch={ctx.branch}
      canMutate={ctx.canMutateHost}
      bots={adapter.bots}
      hostLabel={ctx.hostLabel}
      hostBadge={ctx.hostBadge}
      sortRows={order.sortRows}
      pinItem={order.pinItem}
      selectedId={ctx.activeId ?? null}
      canCreateBot={Boolean(ctx.connectionKey) && ctx.connected}
      supportsStructured={ctx.supportsStructured}
      conversations={adapter.conversations}
      onAddBot={() => useBotsStore.getState().openCreateModal()}
      onSelectBot={select}
      onChangeIcon={(bot, nextIcon) => {
        if (!ctx.canMutateHost(bot.botId)) return
        void useBotsStore.getState().updateBot({
          botId: bot.botId,
          name: bot.name,
          purpose: bot.purpose,
          icon: nextIcon
        })
      }}
      onNewChat={adapter.onNewBotChat}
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

  // Capture the default once. A peer dropping out must never retarget a draft.
  const [selectedHost, setCreationHost] = useState<string | null>(null)
  const creationHost = selectedHost ?? ctx.defaultHost
  const available = ctx.connected && (!creationHost || ctx.writableHosts.some(h => h.id === creationHost))
  useEffect(() => {
    if (!createModalOpen) setCreationHost(null)
    else setCreationHost(previous => previous ?? ctx.defaultHost)
  }, [createModalOpen, ctx.defaultHost])
  useEffect(() => {
    if (!createModalOpen || !available) return
    if (!creationHost) void loadCatalog()
    void loadPlugins(creationHost)
  }, [createModalOpen, available, creationHost, loadCatalog, loadPlugins])

  const localDefaults = useContext(DefaultsContext)
  const remoteDefaults = useDefaults(
    createModalOpen && available && creationHost ? ctx.connectionKey : '',
    creationHost
  )
  const activeDefaults = creationHost ? remoteDefaults : localDefaults
  const launchRows = activeDefaults?.data?.rows ?? []
  const snapshot = useAgentsStore(s => s.pluginsByHost[creationHost]?.snapshot)
  const launchCatalog = creationHost ? snapshot?.catalog ?? remoteDefaults.catalog : catalog
  const structuredCatalog = launchCatalog.filter((entry) => entry.supportsStructured)
  const launchModels = activeDefaults?.data?.modelOptions

  const hostField = !creationHost && !ctx.writableHosts.length ? (
    <div className="hb-bot-fixed-host"><span>{t('botModal.hostLabel')}</span><strong>{ctx.localName}</strong></div>
  ) : (
    <div className="hb-nodes-row">
      {t('botModal.hostLabel')}
      <v-select className="hb-select hb-select--default"
        aria-label={t('botModal.hostLabel')}
        value={creationHost || 'local'}
        onchange={({ detail: { value: v } }) => {
          const nextHost = v === 'local' ? '' : v
          setCreationHost(nextHost)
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
  const conversationTargetBot = conversationModalBotId
    ? ctx.bots.find((b) => b.botId === conversationModalBotId)
    : undefined

  return (
    <>
      {createModalOpen && ctx.creationPane && createPortal(<CreateBotModal
        unavailable={!available}
        models={launchModels}
        defaultsRows={launchRows}
        host={creationHost}
        hostName={creationHost ? ctx.writableHosts.find(h => h.id === creationHost)?.name : ctx.localName}
        hostField={hostField}
        open={createModalOpen}
        structuredCatalog={structuredCatalog}
        onClose={closeCreateModal}
        onCreated={(created) => {
          ctx.onSelectBot(created.botId)
          closeCreateModal()
        }}
      />, ctx.creationPane)}

      <RemoveBotModal
        bot={
          botToRemove
            ? {
                ...botToRemove,
                name: `${botToRemove.name} · ${ctx.hostLabel(botToRemove.botId)}`
              }
            : null
        }
        key={JSON.stringify([ctx.connectionKey, removeModalBotId])}
        conversations={botToRemove ? ctx.conversations(botToRemove.botId) : []}
        writable={Boolean(botToRemove && ctx.connected && ctx.canMutateSession(botToRemove.botId))}
        busy={ctx.sessionBatchBusy}
        onArchive={ctx.archiveConversations}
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
        <NewBotConversationModal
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
  label: 'bot.allSessions' as const,
  page: { Entry: AllSessionsEntry, View: AllSessionsPage },
  panels: [],
  settings: [],
  feature: {
    kind: 'sessions',
    root: 'bot',
    children: ['structured'],
    label: 'sidebar.bots',
    icon: <BotIcon size={18} />,
    order: 10,
    delegation: 'nested',
    activeResource: scope => scope?.startsWith('bot:') ? scope.slice(4) : undefined,
    resourceId: row => row.botId ?? undefined,
    useActions() {
      const adapter = useContext(BotExplorerAdapter)!
      return { select: adapter.onSelectBot, create: { label: 'sidebar.addBot', run: () => useBotsStore.getState().openCreateModal() } }
    },
    Explorer: BotExplorer
  } satisfies SessionFeature,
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
  renderBotEmptyState: (ctx: ShellBotEmptyStateContext) => <BotEmptyState key={ctx.bot?.botId} {...ctx} />
} as const
