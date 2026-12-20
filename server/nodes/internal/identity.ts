import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import {
  generateEd25519KeyPair,
  isValidHex64,
  nodeIdFromPublicKey,
  publicKeyFromEd25519Secret
} from '@harbor/contracts'
import {
  ensureSecurePrivateDir,
  readPrivateJsonFile,
  writePrivateJsonAtomic
} from './secrets.js'

export interface NodeIdentity {
  readonly nodeId: string
  readonly publicKey: string
  readonly secretKey: string
}

export function loadOrCreateNodeIdentity(dir: string): NodeIdentity {
  ensureSecurePrivateDir(dir)
  const file = join(dir, 'identity.json')
  let exists = true
  try {
    lstatSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      exists = false
    } else {
      throw error
    }
  }
  if (exists) {
    const parsed = readPrivateJsonFile<Partial<NodeIdentity>>(file)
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
  writePrivateJsonAtomic(file, identity)
  return identity
}
