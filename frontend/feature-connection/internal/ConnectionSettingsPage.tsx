import { ConnectionCards, CurrentConnection, type AccessKind } from './ConnectionOverview.js'
import { useT } from '../../design-system/index.js'
import { useCallback, useContext, useEffect, useState } from 'react'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import {
  NodesContext,
  useConnectionRuntime,
  useHubStatusController
} from '../../state-connection/index.js'
import { AccessControl } from './AccessControl.js'
import { AccessSettingsTab, DaemonAutostartSection } from './AccessSettingsTab.js'
import { DevicesSettingsTab, PendingSasSection } from './DevicesSettingsTab.js'
import { NodePanel, TargetNodesPanel } from './NodesSettingsTab.js'

export function StartupPage({ target, status }: SettingsPageProps) {
  const { conn } = useConnectionRuntime()
  const report = useCallback((busy: boolean) => status(false, busy, []), [status])
  return <DaemonAutostartSection key={target} host={target} conn={conn} onBusyChange={report} />
}

export function ConnectionSettingsPage({
  target,
  tab,
  close,
  status
}: SettingsPageProps) {
  const runtime = useConnectionRuntime()
  const contextNodes = useContext(NodesContext)
  const hasLocalNodesContext = Boolean(contextNodes ?? runtime.nodes)
  const conn = runtime.conn
  const connected = conn.state === 'connected'
  const [legacyTab, setLegacyTab] = useState<string>()
  useEffect(() => setLegacyTab(undefined), [target, tab])
  const activeTab = legacyTab ?? (tab === 'access' || tab === 'devices' ? 'access' : 'nodes')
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
    status(accessDirty, anyBusy, accessDirty ? ['nodes', 'access'] : [])
  }, [accessDirty, accessBusy, nodesBusy, hubController.busy, status])

  const hub = hubController.status
  const [dialog, setDialog] = useState<AccessKind>()
  const t = useT()
  useEffect(() => setDialog(undefined), [target])
  const nodeProps = { onBusyChange: setNodesBusy, hub }
  if (hub?.lanCandidates) {
    const props = { ...nodeProps, unified: true, dialog, dismiss: () => setDialog(undefined) }
    return <div className="hb-connections hb-pref-form" key={target}>
      <PendingSasSection controller={hubController} />
      <AccessSettingsTab unified conn={conn} controller={hubController} host={target}
        remote={runtime.remote} onStateChange={handleAccessStateChange}/>
      <ConnectionCards controller={hubController} onOpen={setDialog}/>
      <section className="hb-connection-list">
        <h3>{t('hub.mine')}</h3>
        {target || !hasLocalNodesContext ? (
          <TargetNodesPanel host={target} connected={connected} {...props} />
        ) : <NodePanel {...props}/>}
        <DevicesSettingsTab controller={hubController} close={close} hidePending compact/>
      </section>
    </div>
  }
  return (
    <>
      {!target && <CurrentConnection diagnostics={hub?.directDiagnostics} path={hub?.connectionPath} />}
      {hub && <div className="hb-nodes-row">
        {(['nodes', 'access'] as const).map(key =>
          <v-button className="hb-btn hb-btn--secondary" key={key} disabled={activeTab === key}
            onClick={() => setLegacyTab(key)}>{t(key === 'nodes' ? 'prefs.connectionNodes' : 'prefs.connectionAccess')}</v-button>)}
      </div>}
      <div hidden={activeTab !== 'nodes'} data-testid="connection-tab-nodes">
        <PendingSasSection controller={hubController} kind="node" />
        <AccessControl controller={hubController} kind="node" />
        {target || !hasLocalNodesContext ? (
          <TargetNodesPanel key={target || 'local'} host={target} connected={connected} {...nodeProps} />
        ) : <NodePanel {...nodeProps} />}
      </div>
      <div hidden={activeTab !== 'access'} data-testid="connection-tab-access">
        <PendingSasSection controller={hubController} kind="device" />
        <AccessControl controller={hubController} kind="device" />
      </div>
      <AccessSettingsTab key={target} conn={conn} controller={hubController} host={target}
        remote={runtime.remote} onStateChange={handleAccessStateChange} showAccess={activeTab === 'access'}>
        <DevicesSettingsTab controller={hubController} close={close} hidePending />
      </AccessSettingsTab>
    </>
  )
}
