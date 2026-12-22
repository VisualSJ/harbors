import { readdirSync } from 'node:fs'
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

function identityError(reason: string): Error {
  return new Error(`节点身份异常（${reason}）。请停止服务并从本机备份恢复原 data/nodes 目录。无法恢复时请使用新数据目录并重新配对。`)
}

function readIdentityFile<T>(path: string): T {
  try {
    return readPrivateJsonFile<T>(path)
  } catch (error) {
    const symlink = error instanceof Error && error.message.includes('symlink')
    throw identityError(symlink ? '拒绝 symlink' : '身份文件或校验记录损坏或不可读')
  }
}

export function loadOrCreateNodeIdentity(dir: string): NodeIdentity {
  ensureSecurePrivateDir(dir)
  const file = join(dir, 'identity.json')
  const pin = join(dir, 'identity-id.json')
  const entries = readdirSync(dir)
  let identity: NodeIdentity
  if (entries.includes('identity.json')) {
    const parsed = readIdentityFile<Partial<NodeIdentity> | null>(file)
    if (
      !parsed || !isValidHex64(parsed.secretKey) || !isValidHex64(parsed.publicKey) ||
      publicKeyFromEd25519Secret(parsed.secretKey) !== parsed.publicKey
    ) throw identityError('身份密钥损坏或不匹配')
    const nodeId = nodeIdFromPublicKey(parsed.publicKey)
    if (parsed.nodeId !== undefined && parsed.nodeId !== nodeId) throw identityError('节点 ID 不匹配')
    identity = { nodeId, publicKey: parsed.publicKey, secretKey: parsed.secretKey }
  } else {
    // Older installations lack the pin. State, legacy keys and interrupted writes
    // are all evidence that this is not a fresh identity directory.
    if (entries.some(name => /^(identity[.-]|state[.]json|secrets[.]json)/.test(name))) {
      throw identityError('缺少 identity.json')
    }
    const pair = generateEd25519KeyPair()
    identity = { nodeId: nodeIdFromPublicKey(pair.publicKey), ...pair }
    writePrivateJsonAtomic(file, identity, 'create')
  }
  if (entries.includes('identity-id.json')) {
    if (readIdentityFile<unknown>(pin) !== identity.nodeId) throw identityError('身份与本机记录不符')
  } else {
    writePrivateJsonAtomic(pin, identity.nodeId, 'create')
  }
  return identity
}
