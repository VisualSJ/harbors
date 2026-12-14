import { expect, it } from 'vitest'
import { CHAT_ATTACHMENT_LIMITS, CHAT_IMAGE_TYPES, defaultAttachmentCapabilities } from '../index.js'

it('exposes byte limits and defaults unknown adapters to no attachment support', () => {
  expect(CHAT_ATTACHMENT_LIMITS).toEqual({
    image: 4194304, file: 10485760, count: 8, total: 20971520, inlineText: 262144
  })
  expect(CHAT_IMAGE_TYPES).toEqual(['image/png', 'image/jpeg', 'image/webp'])
  for (const kind of ['claude', 'codex', 'antigravity'])
    expect(defaultAttachmentCapabilities(kind)).toEqual({ images: true, files: true })
  for (const kind of ['acp', 'generic', null])
    expect(defaultAttachmentCapabilities(kind)).toEqual({ images: false, files: false })
})
