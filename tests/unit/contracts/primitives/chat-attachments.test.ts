import { expect, it } from 'vitest'
import { CHAT_ATTACHMENT_LIMITS, CHAT_IMAGE_TYPES, defaultAttachmentCapabilities } from '../../../../contracts/primitives/index.js'

it('exposes byte limits and defaults unknown adapters to no attachment support', () => {
  expect(CHAT_ATTACHMENT_LIMITS).toEqual({
    image: 4194304, file: 10485760, count: 8, total: 20971520, inlineText: 262144
  })
  expect(CHAT_IMAGE_TYPES).toEqual(['image/png', 'image/jpeg', 'image/webp'])
  for (const kind of ['claude', 'codex'])
    expect(defaultAttachmentCapabilities(kind)).toEqual({ images: true, files: true })
  for (const kind of ['antigravity', 'acp'])
    expect(defaultAttachmentCapabilities(kind)).toEqual({ images: false, files: true })
  for (const kind of ['generic', null])
    expect(defaultAttachmentCapabilities(kind)).toEqual({ images: false, files: false })
})
