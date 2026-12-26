import { useLayoutEffect, useState } from 'react'
import { EmptyState, useT } from '../../design-system/index.js'
import {
  CommandBar, FeatureContent, StandardExplorer, usePageShellSlots,
  type CollectionFeature, type ExplorerObject, type ObjectView, type OpenSessionOutcome
} from '../../plugin-api/index.js'

export function FeatureView({ feature, views, active, request }: {
  feature: CollectionFeature
  views: readonly ObjectView[]
  active: boolean
  request?: { id: string; host?: string }
}) {
  const t = useT()
  const collection = feature.useCollection()
  const navigation = usePageShellSlots()?.navigation
  const selection = navigation?.selection
  const [failure, setFailure] = useState(false)
  const items = collection.items.filter(item => item.parent
    ? feature.children?.includes(item.kind)
    : item.kind === feature.root)
  const item = items.find(row => row.id === selection?.id && row.host === selection.host)
  const View = item && views.find(view => view.kind === item.kind)?.View
  function settled(result: OpenSessionOutcome) {
    setFailure(result.status === 'unavailable')
  }
  function open(row: ExplorerObject) {
    const outcome = navigation?.open({ id: row.id, host: row.host, sessionId: row.sessionId }, { onSettled: settled })
    if (outcome) settled(outcome)
  }
  useLayoutEffect(() => {
    if (!active || !request || collection.loading) return
    const target = items.find(row => row.id === request.id && row.host === (request.host ?? ''))
    if (target) open(target)
    else setFailure(true)
  }, [active, request, collection.loading])
  const props = { ...collection, items, selection, open }
  const Toolbar = feature.Toolbar
  return <div className="hb-feature-view" hidden={!active}>
    {active && <FeatureContent title={item?.title} actions={<CommandBar commands={item?.commands} />}
      toolbar={Toolbar ? <Toolbar {...props} /> : <CommandBar commands={collection.commands} />}
      explorer={<StandardExplorer feature={feature} {...props} />} />}
    {failure && <div role="alert">{t('pageSession.chatUnavailable')}</div>}
    {item && View ? <View key={JSON.stringify([item.host, item.id])} item={item} /> :
      <v-panel padding="none" className="hb-panel">

        <div className="hb-panel__body"><EmptyState title={item?.title ?? collection.empty} description={item?.detail} /></div>
      </v-panel>}
  </div>
}
