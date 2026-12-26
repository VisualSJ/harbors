import { CommandBar, type SessionExplorerContext, type SessionFeature } from '../../plugin-api/index.js'
import type { SessionRecord } from '@harbor/contracts'
import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { ChevronDownIcon, ChevronRightIcon, PlusIcon, useT } from '../../design-system/index.js'
import { computeTotalAttentionCount, deriveBotRailStatus, delegationOrigin } from './app-shell-helpers.js'

export function resourceSummary(rows: readonly SessionRecord[], localNodeId?: string) {
  const unique = [...new Map(rows.map(row => [row.sessionId, row])).values()]
  return { ...deriveBotRailStatus([], unique, localNodeId), count: computeTotalAttentionCount(unique, localNodeId) }
}

export function explorerSummaries(sessions: readonly SessionRecord[], localNodeId?: string) {
  const groups = new Map<string, SessionRecord[]>()
  for (const row of sessions) {
    if (row.management === 'archived' || row.sideOfSessionId) continue
    const parent = delegationOrigin(row, localNodeId)?.parentBotId
    const owner = parent || row.botId
    const keys = [owner ? 'bot' : 'project']
    if (owner) keys.push('bot:' + owner)
    if (row.botId && row.botId !== owner) keys.push('bot:' + row.botId)
    if (!row.botId) keys.push('project:' + row.workspaceId)
    for (const key of keys) {
      const group = groups.get(key) ?? []
      group.push(row)
      groups.set(key, group)
    }
  }
  return new Map([...groups].map(([id, rows]) => [id, resourceSummary(rows, localNodeId)]))
}

export function ResourceExplorer({ memory, id, children }: {
  memory: Map<string, number>; id: string; children: ReactNode
}) {
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    el.scrollTop = memory.get(id) ?? 0
    return () => { memory.set(id, el.scrollTop) }
  }, [id, memory])
  return <div className="hb-explorer-list" ref={list}>{children}</div>
}

export function ResourceRow({ name, expanded, toggle, row, children, readOnly }: {
  readOnly?: boolean
  name: string; expanded: boolean; toggle: () => void
  row: ReactNode; children: ReactNode
}) {
  const t = useT()
  const branchId = useId()
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon
  return <section className="hb-resource">
    <div className="hb-resource__head">
      <v-button type="button" aria-label={t(expanded ? 'tools.collapse' : 'tools.expand') + ' · ' + name}
        aria-expanded={String(expanded)} aria-controls={expanded ? branchId : undefined} onClick={toggle}><Chevron size={14} /></v-button>
      {row}
    </div>
    {readOnly && <small className="hb-sidebar__item-sub" title={t('nodes.readonlyHint')}>{t('nodes.readonlyBadge')}</small>}
    {expanded && <div id={branchId} role="group" aria-label={name} className="hb-explorer-children">{children}</div>}
  </section>
}

export function SessionBrowser({ feature, ctx, render }: {
  feature: SessionFeature
  ctx: SessionExplorerContext
  render: (actions: ReactNode, content: ReactNode) => ReactNode
}) {
  const t = useT()
  const { select, create } = feature.useActions(ctx)
  return render(create && <CommandBar commands={[{
    id: 'create', label: t(create.label), icon: <PlusIcon size={16} />,
    disabled: !ctx.connected || create.disabled, run: create.run
  }]} />, <feature.Explorer ctx={ctx} select={select} />)
}
