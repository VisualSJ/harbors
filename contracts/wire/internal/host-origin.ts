import { OFFICIAL_HUB_NAME } from './hub.js'

const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'

// nodeId already is SHA-256(raw Ed25519 public key), represented as 64 hex digits.
export function relayHostLabel(nodeId: string): string {
  if (!/^[a-f0-9]{64}$/.test(nodeId)) throw Error('Invalid relay nodeId')
  let bits = 0
  let value = 0
  let out = ''
  for (const digit of nodeId) {
    value = (value << 4) | Number.parseInt(digit, 16)
    bits += 4
    if (bits >= 5) {
      bits -= 5
      out += alphabet[(value >>> bits) & 31]
    }
  }
  return out + alphabet[(value << 4) & 31]
}

export function relayHostNodeId(host: string, domain: string): string | undefined {
  if (!host.endsWith('.' + domain)) return
  const label = host.slice(0, -domain.length - 1)
  // Only one significant bit remains in the last digit. Reject aliases.
  if (!/^[a-z2-7]{51}[aq]$/.test(label)) return
  let value = 0
  let bits = 0
  let hex = ''
  for (const digit of label) {
    value = (value << 5) | alphabet.indexOf(digit)
    bits += 5
    while (bits >= 4 && hex.length < 64) {
      bits -= 4
      hex += ((value >>> bits) & 15).toString(16)
    }
  }
  return hex
}

export function officialBrowserOrigin(nodeId: string): string {
  return `https://${relayHostLabel(nodeId)}.${OFFICIAL_HUB_NAME}`
}
