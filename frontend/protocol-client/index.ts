export { authorizeLocalBrowser, workbenchGrantKey } from './internal/local-browser.js'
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
