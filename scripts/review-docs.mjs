import { productDocs } from './product-docs.mjs'
import { git, reviewDiff } from './review-diff.mjs'

const { base, changes, range } = reviewDiff('review:docs')
const files = new Set()
for (let i = 0; i < changes.length - 1; i += 2) files.add(changes[i + 1])
if (range.length === 1) {
  for (const file of git('ls-files', '-z', '--others', '--exclude-standard').split('\0')) {
    if (file) files.add(file)
  }
}

console.log('### 产品文档变化（仅供评审）\n')
console.log('比较基线 `' + base.slice(0, 12) + '`。请核对功能清单、操作流程和验收标准。无行为变化时在 PR 说明理由。\n')
const paths = [...files]
let count = 0
for (const { file, sources } of productDocs) {
  const hits = sources.filter(prefix => paths.some(path => path.startsWith(prefix)))
  if (!hits.length) continue
  // Render only known prefixes, never filenames from the incoming diff.
  const status = files.has(file) ? '设计页有变更，待核对' : '设计页未变更，请核对或说明'
  console.log('- ' + status + ' `' + file + '` ← ' + hits.map(p => '`' + p + '`').join('、'))
  count++
}
if (!count) console.log('未命中已登记的源码路径，仍需评审用户可见行为。')
