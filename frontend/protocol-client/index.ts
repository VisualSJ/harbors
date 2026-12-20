export { authorizeLocalBrowser, workbenchGrantKey } from './internal/local-browser.js'
export {
  cancelActiveHubPairing,
  clearStoredHubTarget,
  consumePairFragmentFromLocation,
  getIntegrityTamperedMessage,
  getOrCreateBrowserDeviceIdentity,
  getSelectedHubTargetId,
  isHubClient,
  isHubHostPickerRequested,
  listStoredHubTargets,
  onHubTargetsChanged,
  onIntegrityTampered,
  readStoredHubTarget,
  removeStoredHubTarget,
  requestHubHostPicker,
  resetHubClientMemoryForTests,
  resolveHubEndpointConfig,
  saveStoredHubTarget,
  selectHubTarget,
  setIntegrityTamperedMessage,
  verifyHubBundleIntegrity,
  type HubGateMode,
  type StoredTargetBinding
} from './internal/hub-e2ee.js'
export {
  HarborProtocolClient,
  getHostBridge,
  isAllowedEndpoint,
  isLanClient,
  lanAccess,
  buildLocalImagePreviewUrl,
  fetchLocalImageBlobUrl,
  createProtocolClient,
  sharedProtocolClient,
  readInitialConnectionConfig,
  saveConnectionConfig,
  type ConnectionState,
  type ConnectionSnapshot,
  type HarborHostBridge,
  type LocalImageFetchOptions,
  type RpcCallOptions,
  type ProtocolClientConfig,
  type PtyDataMessage
} from './internal/client.js'
export { clientDiagnostics, clientTrace, notify as notifyListener, recordClientDiagnostic } from './internal/diagnostics.js'
export { sessionFromReply } from './internal/session-reply.js'
