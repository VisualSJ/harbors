import { expect, it } from 'vitest'
import { resolveWorkerModel } from '../../../../server/rpc-dispatcher/internal/rpc-helpers.js'

const base = { model: 'opus', effort: 'high' }

it.each([
  ['inherits the selection', {}, { model: 'opus', effort: 'high' }],
  ['keeps effort for the same model', { model: 'opus' }, { model: 'opus', effort: 'high' }],
  ['drops effort for a different model', { model: 'haiku' }, { model: 'haiku', effort: undefined }],
  ['overrides effort alone', { effort: 'low' }, { model: 'opus', effort: 'low' }],
  ['accepts both overrides', { model: 'haiku', effort: 'low' }, { model: 'haiku', effort: 'low' }]
] as const)('Worker %s', (_, override, expected) => {
  expect(resolveWorkerModel(base, override)).toStrictEqual(expected)
})
