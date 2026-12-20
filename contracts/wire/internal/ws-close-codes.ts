/**
 * Unified WebSocket application-layer close codes (4000–4099) for Harbors.
 *
 * Codes 4000–4004 are frozen for 100% backward compatibility with existing
 * hub/router, hub/server, server/nodes, server/transport-ws, and
 * frontend/protocol-client/internal/client.ts semantics.
 */
export const WS_CLOSE_CODES = Object.freeze({
  /** Existing session was replaced by a newer connection for the same node/actor. */
  REPLACED: 4000,
  /** Missing/invalid credentials, expired invite, or unauthorized access. */
  UNAUTHORIZED: 4001,
  /** Malformed frame, schema violation, or protocol version mismatch. */
  PROTOCOL_ERROR: 4002,
  /** Device or peer authorization was explicitly revoked or denied. */
  REVOKED: 4003,
  /** Host disabled LAN/Hub remote access or stopped the remote entry. */
  LAN_STOPPED: 4004,
  /** Target host is currently offline or unreachable through the relay. */
  HOST_OFFLINE: 4005,
  /** Explicit handshake/cryptographic authentication failure. */
  AUTH_FAILED: 4006
} as const)

export type WsCloseCodeName = keyof typeof WS_CLOSE_CODES
export type WsCloseCode = (typeof WS_CLOSE_CODES)[WsCloseCodeName]
