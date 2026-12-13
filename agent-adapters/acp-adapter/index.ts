export { createAcpAdapter } from './internal/adapter.js'
export {
  createAcpProtocolState,
  encodeJsonRpcRequest,
  encodeJsonRpcNotification,
  encodeJsonRpcResponse,
  parseAcpJsonRpcMessage,
  type AcpProtocolState,
  type JsonRpcId
} from './internal/protocol.js'
