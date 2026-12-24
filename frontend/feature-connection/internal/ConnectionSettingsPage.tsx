import { useCallback, useContext, useEffect, useState } from 'react'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import {
  NodesContext,
  useConnectionRuntime,
  useHubStatusController
} from '../../state-connection/index.js'
import { AccessSettingsTab } from './AccessSettingsTab.js'
import { DevicesSettingsTab } from './DevicesSettingsTab.js'
import { NodePanel, TargetNodesPanel } from './NodesSettingsTab.js'

export function ConnectionSettingsPage({
  target,
  tab,
  close,
  status,
  onSelectTab
}: SettingsPageProps) {
  const runtime = useConnectionRuntime()
  const contextNodes = useContext(NodesContext)
  const hasLocalNodesContext = Boolean(contextNodes ?? runtime.nodes)
  const conn = runtime.conn
  const connected = conn.state === 'connected'
  const activeTab = tab === 'nodes' || tab === 'devices' ? tab : 'access'
  const hubController = useHubStatusController(connected, target)

  const [accessDirty, setAccessDirty] = useState(false)
  const [accessBusy, setAccessBusy] = useState(false)
  const [nodesBusy, setNodesBusy] = useState(false)

  const handleAccessStateChange = useCallback((dirty: boolean, busy: boolean) => {
    setAccessDirty(dirty)
    setAccessBusy(busy)
  }, [])

  useEffect(() => {
    const anyBusy = hubController.busy || accessBusy || nodesBusy
    status(accessDirty, anyBusy, accessDirty ? ['access'] : [])
  }, [accessDirty, accessBusy, nodesBusy, hubController.busy, status])

  const pendingSasCount = hubController.status?.pending.length ?? 0
  const reviewPendingSas = onSelectTab ? () => onSelectTab('devices') : undefined

  return (
    <>
      <div hidden={activeTab !== 'access'} data-testid="connection-tab-access">
        <AccessSettingsTab
          conn={conn}
          remote={runtime.remote}
          controller={hubController}
          host={target}
          onReviewPendingSas={reviewPendingSas}
          onStateChange={handleAccessStateChange}
        />
      </div>

      <div hidden={activeTab !== 'nodes'} data-testid="connection-tab-nodes">
        {target || !hasLocalNodesContext ? (
          <TargetNodesPanel
            key={target || 'local'}
            host={target}
            connected={connected}
            onBusyChange={setNodesBusy}
            pendingSasCount={pendingSasCount}
            onReviewPendingSas={reviewPendingSas}
          />
        ) : (
          <NodePanel
            onBusyChange={setNodesBusy}
            pendingSasCount={pendingSasCount}
            onReviewPendingSas={reviewPendingSas}
          />
        )}
      </div>

      <div hidden={activeTab !== 'devices'} data-testid="connection-tab-devices">
        <DevicesSettingsTab controller={hubController} close={close} />
      </div>
    </>
  )
}
