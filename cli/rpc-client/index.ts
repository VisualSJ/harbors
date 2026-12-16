export {
  connectRpcClient,
  type HarborRpcClient,
  type RpcCallOptions,
  type RpcClientOptions
} from './internal/client.js'

export {
  resolveHarborHome,
  resolveDaemonPaths,
  readDaemonPid,
  readDaemonToken,
  probeDaemonSocket,
  checkBusinessCompatibility,
  resolveServerEntry,
  spawnDaemon,
  ensureDaemonRunning,
  verifySocketDirTrust,
  verifySocketParentTrust,
  type DaemonPaths,
  type SocketProbeState,
  type SpawnDaemonOptions,
  type DaemonLaunchInfo
} from '../daemon-launcher/index.js'
