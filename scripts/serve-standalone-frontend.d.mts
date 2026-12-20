export interface StandaloneCspOptions {
  readonly allowLoopbackWs?: boolean
}

export interface StandaloneFrontendServerOptions extends StandaloneCspOptions {
  readonly staticDir: string
  readonly host?: string
  readonly port?: number
  readonly allowedRelays?: readonly string[]
  readonly relayConfigPath?: string | null
  readonly adminToken?: string
  readonly allowConfigWrite?: boolean
  readonly trustProxy?: boolean
  readonly tls?: {
    readonly cert: string | Buffer
    readonly key: string | Buffer
  }
}

export interface StandaloneFrontendServerHandle {
  readonly host: string
  readonly port: number
  readonly httpUrl: string
  getCurrentCsp(): string
  getAllowedRelays(): string[]
  reloadRelays(nextRelays?: readonly string[]): {
    readonly allowedRelays: string[]
    readonly cspHeader: string
  }
  close(): Promise<void>
}

export function normalizeAllowedRelayOrigin(
  raw: string,
  options?: StandaloneCspOptions
): string

export function normalizeAllowedRelays(
  allowedRelays?: readonly string[],
  options?: StandaloneCspOptions
): string[]

export function buildStandaloneCspHeader(
  allowedRelays?: readonly string[],
  options?: StandaloneCspOptions
): string

export function createStandaloneFrontendServer(
  options: StandaloneFrontendServerOptions
): Promise<StandaloneFrontendServerHandle>
