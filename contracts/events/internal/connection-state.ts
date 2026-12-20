/**
 * Explicit discriminated connection and lifecycle state enums for Harbors (M3).
 *
 * Legacy boolean fields (`online`, `enabled`, `allowLan`, `allowOfficial`,
 * `revoked`, `lanStopped`, etc.) are preserved alongside these explicit enums
 * for full backward compatibility.
 */

export const HUB_LINK_STATES = Object.freeze([
  'disabled',
  'starting',
  'connecting',
  'authenticating',
  'connected',
  'reconnecting',
  'disconnected',
  'auth_failed',
  'config_invalid',
  'failed',
  'unknown'
] as const)

export type HubLinkState = (typeof HUB_LINK_STATES)[number]

export const PEER_LINK_STATES = Object.freeze([
  'paused',
  'handshaking',
  'pending_sas',
  'connected',
  'offline',
  'auth_failed',
  'unknown'
] as const)

export type PeerLinkState = (typeof PEER_LINK_STATES)[number]

export const CLIENT_CONNECTION_STATES = Object.freeze([
  'connecting',
  'connected',
  'reconnecting',
  'disconnected',
  'host_offline',
  'revoked',
  'auth_failed',
  'error',
  'unknown'
] as const)

export type ClientConnectionState = (typeof CLIENT_CONNECTION_STATES)[number]

export const AUTOSTART_STATES = Object.freeze([
  'disabled',
  'enabled',
  'error',
  'unknown'
] as const)

export type AutostartState = (typeof AUTOSTART_STATES)[number]
