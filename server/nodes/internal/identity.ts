import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  generateEd25519KeyPair,
  isValidHex64,
  nodeIdFromPublicKey,
  publicKeyFromEd25519Secret
} from '@harbor/contracts'

export interface NodeIdentity {
  readonly nodeId: string
  readonly publicKey: string
  readonly secretKey: string
}

export function loadOrCreateNodeIdentity(dir: string): NodeIdentity {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'identity.json')
  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<NodeIdentity>
    if (
      isValidHex64(parsed.secretKey) &&
      isValidHex64(parsed.publicKey) &&
      publicKeyFromEd25519Secret(parsed.secretKey) === parsed.publicKey
    ) {
      const derivedId = nodeIdFromPublicKey(parsed.publicKey)
      if (!parsed.nodeId || parsed.nodeId === derivedId) {
        return {
          nodeId: derivedId,
          publicKey: parsed.publicKey,
          secretKey: parsed.secretKey
        }
      }
    }
    throw new Error('Corrupted data/nodes/identity.json')
  }

  const pair = generateEd25519KeyPair()
  const identity: NodeIdentity = {
    nodeId: nodeIdFromPublicKey(pair.publicKey),
    publicKey: pair.publicKey,
    secretKey: pair.secretKey
  }
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(identity, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, file)
  return identity
}
