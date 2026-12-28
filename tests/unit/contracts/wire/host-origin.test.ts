import { expect, it } from 'vitest'
import { OFFICIAL_HUB_NAME, officialBrowserOrigin, relayHostLabel, relayHostNodeId } from '@harbor/contracts'

it('uses every identity bit and accepts only the canonical label under the configured relay', () => {
  const prefix = '0'.repeat(63)
  const origins = new Set<string>()
  for (const bit of ['0', '1']) {
    const id = prefix + bit
    const origin = officialBrowserOrigin(id)
    origins.add(origin)
    const label = 'a'.repeat(51) + (bit === '0' ? 'a' : 'q')
    const domain = label + '.' + OFFICIAL_HUB_NAME
    expect(origin).toBe('https://' + domain)
    expect(relayHostNodeId(domain, OFFICIAL_HUB_NAME)).toBe(id)
    for (const host of [
      domain + '.invalid',
      'other.' + domain,
      OFFICIAL_HUB_NAME,
      domain.toUpperCase(),
      label.slice(0, -1) + (bit === '0' ? 'b' : 'r') + '.' + OFFICIAL_HUB_NAME
    ])
      expect(relayHostNodeId(host, OFFICIAL_HUB_NAME)).toBeUndefined()
  }
  expect(origins.size).toBe(2)
  for (const invalid of [prefix, prefix + 'g', 'F'.repeat(64)])
    expect(() => relayHostLabel(invalid)).toThrow('Invalid relay nodeId')
})
