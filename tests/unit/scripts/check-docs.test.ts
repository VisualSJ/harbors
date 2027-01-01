import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const script = fileURLToPath(new URL('../../../scripts/check-docs.mjs', import.meta.url))
const sections = ['architecture', 'protocol', 'security', 'guides', 'design', 'adr', 'roadmap']
const archive = 'docs/roadmap/archive/2026-12-20-review.md'
const decision = 'docs/adr/ADR-0001-example.md'
const status = '- **状态**: Accepted\n- **日期**: 2026-12-20'
const row = '| [ADR-0001](ADR-0001-example.md) | Example | Accepted | 2026-12-20 |'
const current = '[规则](../architecture/rule.md)'

const design = 'docs/design/'
const feature = design + 'features/task.md'
const names = ['task', 'bot', 'project', 'agents', 'settings', 'workbench', 'agent-chat', 'terminal', 'multi-host', 'worker']
const headings = ['功能定位', '功能清单', '页面与操作入口', '核心业务流程', '数据归属与状态变化', '与其他模块的关系', '异常与权限边界', '验收标准']
const pathFor = (name: string) => (name === 'workbench' ? '' : 'features/') + name + '.md'
const rowFor = (name: string) => '| [' + name + '](' + pathFor(name) + ') |'
const designIndex = ['[地图](information-architecture.md)', '## 一级功能模块', ...names.slice(0, 5).map(rowFor),
  '## 跨模块核心能力', ...names.slice(5, 9).map(rowFor), '## 专题', rowFor('worker')].join('\n')
function productPage(name: string, group: string) {
  return ['# ' + name, '[产品设计](' + (name === 'workbench' ? '' : '../') + 'README.md) / ' + group + ' / ' + name,
    ...headings.map(h => '## ' + h + '\n内容')].join('\n')
}

function run(changes: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'check-docs-'))
  const fixture = {
    ...Object.fromEntries(sections.map(s => [`docs/${s}/README.md`, ''])),
    ...Object.fromEntries(['agent', 'agent-chat', 'bot', 'connection', 'developer', 'settings', 'task', 'terminal']
      .map(n => ['frontend/feature-' + n + '/index.ts', ''])),
    [design + 'README.md']: designIndex,
    [design + 'information-architecture.md']: '## 功能地图\n' + names.slice(0, 5).map(rowFor).join('\n') + '\n## 关联\n' + names.slice(5).map(rowFor).join('\n'),
    ...Object.fromEntries(names.map((n, i) => [design + pathFor(n),
      productPage(n, i < 5 ? '一级功能模块' : i < 9 ? '跨模块核心能力' : 'Bots 的子功能')])),
    'README.md': '[Docs](docs/README.md)',
    'README.zh-CN.md': '[文档](./docs/)',
    'AGENTS.md': '',
    'RELEASING.md': '',
    'docs/README.md': sections.map(s => `[${s}](${s}/README.md)`).join('\n'),
    'docs/architecture/README.md': '[规则](rule.md)',
    'docs/architecture/rule.md': '# 1. `API`（入口）\n## 查询\n## 查询',
    'docs/adr/README.md': '[模板](TEMPLATE.md)\n' + row,
    'docs/adr/TEMPLATE.md': '',
    [decision]: '# ADR-0001 Example\n' + status + '\n' + current,
    'docs/roadmap/README.md': '[模板](specs/TEMPLATE.md) [审核](archive/2026-12-20-review.md)',
    'docs/roadmap/specs/TEMPLATE.md': '',
    [archive]: '# 审核\n- **状态**：`Archived`\n[规则](../../architecture/rule.md)\n## 原稿\n- **状态**：Draft',
    ...changes
  }
  try {
    for (const [file, text] of Object.entries(fixture)) {
      const path = join(dir, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text)
    }
    return spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it('resolves real links, repeated headings and image references while ignoring examples and historical states', () => {
  const result = run({
    'docs/images/a (1).png': '',
    'AGENTS.md': [
      '[查询](docs/architecture/rule.md?plain=1#%E6%9F%A5%E8%AF%A2-1 "标题")',
      '[入口](/docs/architecture/rule.md#1-api入口)',
      '![图][shot]', '[shot]: <docs/images/a (1).png>',
      '<img src="docs/images/a%20(1).png">', '[外部](https://example.org/) [邮件](mailto:a@example.org)',
      '``[示例](bad.md) `x` ``', '`<img src="bad.png">`', '<!-- [注释](bad.md) -->',
      '````md', '```', '[嵌套](bad.md)', '````', '> ~~~', '> [引用](bad.md)', '> ~~~',
      '    [代码](bad.md)', '\\[转义](bad.md)'
    ].join('\n')
  })
  expect(result.stderr).toBe('')
  expect(result.status).toBe(0)
})

it('reports each root file with the source line and rejects broken, escaping and malformed paths', () => {
  const result = run({
    'README.md': '[文档](docs/)\n[![徽章](missing.png)](missing.md)',
    'README.zh-CN.md': '[文档](docs/)\n<img src="./lost.svg">',
    'AGENTS.md': '[规则](docs/architecture/rule.md#不存在)\n[越界](../README.md)',
    'RELEASING.md': '[协议][bad]\n[bad]: docs/%ZZ.md',
    'docs/protocol/README.md': '[缺失页](missing.md)\n![缺失截图](missing.png)'
  })
  expect(result.status).toBe(1)
  for (const text of ['README.md:2: 找不到图片', 'missing.md', 'README.zh-CN.md:2:', 'AGENTS.md:1: 找不到 Markdown 锚点',
    'AGENTS.md:2:', 'RELEASING.md:1: 无效的 URL 编码', 'docs/protocol/README.md:1: 找不到本地目标',
    'docs/protocol/README.md:2: 找不到图片']) expect(result.stderr).toContain(text)
})

it('separates direct index coverage from reachability and flags unused images', () => {
  const result = run({
    'docs/architecture/README.md': '',
    'docs/design/README.md': designIndex + '\n' + current,
    'docs/security/a.md': '[B](b.md)', 'docs/security/b.md': '[A](a.md)',
    'docs/unused.png': ''
  })
  expect(result.stderr).toContain('目录索引未收录 docs/architecture/rule.md')
  expect(result.stderr).not.toContain('rule.md:1: 从')
  expect(result.stderr).toContain('docs/security/a.md:1: 从 docs/README.md 不可达')
  expect(result.stderr).toContain('docs/unused.png:1: 图片未被引用')
})

it('requires the archive status and an actual current page above the historical body', () => {
  const result = run({
    [archive]: '# 审核\n- **状态**：Draft\n[索引](../../design/README.md)\n## 原稿\n- **状态**：Archived\n[规则](../../architecture/rule.md)',
    'docs/roadmap/specs/2026-13-invalid.md': '# 稿\n- **状态**：Archived'
  })
  for (const text of ['页首缺少现行文档回链', '状态应为 Archived', '方案或归档文件名', '状态应为 Draft']) {
    expect(result.stderr).toContain(text)
  }
})

it('checks ADR identity, unique numbers, current references and the indexed decision status', () => {
  const result = run({
    [decision]: '# ADR-0002 Example\n' + status.replace('Accepted', 'Proposed'),
    'docs/adr/ADR-0001-duplicate.md': '# ADR-0001 Other\n' + status + '\n' + current,
    'docs/adr/ADR-02-bad.md': '',
    'RELEASING.md': '[ADR-0002](docs/adr/ADR-0001-example.md)'
  })
  for (const text of ['ADR 编号重复', '标题应以 ADR-0001', '页首缺少现行文档回链', '状态或日期与记录不一致',
    'ADR 文件名', 'ADR-0002 与链接目标不符']) expect(result.stderr).toContain(text)
})

it('requires a superseding decision to link back without changing the original decision', () => {
  const replacement = 'Superseded by [ADR-0002](ADR-0002-new.md)'
  const next = 'docs/adr/ADR-0002-new.md'
  const records = {
    'docs/adr/README.md': '[模板](TEMPLATE.md)\n' + row.replace('Accepted', replacement) + '\n| [ADR-0002](ADR-0002-new.md) | New | Accepted | 2026-12-20 |',
    [decision]: '# ADR-0001 Example\n' + status.replace('Accepted', replacement) + '\n' + current,
    [next]: '# ADR-0002 New\n' + status + '\n' + current
  }
  expect(run(records).stderr).toContain('回链 ADR-0001')
  expect(run({ ...records, [next]: records[next] + '\n[ADR-0001](ADR-0001-example.md)' }).status).toBe(0)
})

it('checks only ledger rows and does not treat command pipes or archived IDs as record fields', () => {
  const backlog = 'docs/roadmap/backlog.md'
  const planned = '| `P-001` | `one|two` | A | `Planned` | [方案](specs/2026-12-change.md) |'
  const draft = 'docs/roadmap/specs/2026-12-change.md'
  const changes = {
    'docs/roadmap/README.md': '[模板](specs/TEMPLATE.md) [审核](archive/2026-12-20-review.md) [需求](backlog.md) [方案](specs/2026-12-change.md)',
    [draft]: '# 方案\n- **状态**：In Progress\n[需求](../backlog.md)',
    [archive]: '# 审核\n- **状态**：Archived\n[规则](../../architecture/rule.md)\n## 历史\n| `P-001` | A | B | Old | C |',
    [backlog]: planned
  }
  expect(run(changes).status).toBe(0)
  const result = run({ ...changes, [backlog]: planned + '\n' + planned.replace('Planned', 'Old') })
  expect(result.stderr).toContain('需求编号格式错误或重复 P-001')
  expect(result.stderr).toContain('P-001 需求状态无效')
})

it('checks local image links with titles and parentheses and skips inline examples', () => {
  const result = run({
    'docs/images/one (2).png': '',
    'RELEASING.md': [
      '![图](docs/images/one%20(2).png "本地图")',
      '![图](<docs/images/one (2).png>)',
      '`[代码](bad.md)` [文件](bad(2).md "坏链接")',
      '[隐藏](#假的标题)',
      '```', '# 假的标题', '```'
    ].join('\n')
  })
  expect(result.status).toBe(1)
  expect(result.stderr.trim().split('\n')).toHaveLength(2)
  expect(result.stderr).toContain('bad(2).md')
  expect(result.stderr).toContain('找不到 Markdown 锚点 #假的标题')
})

it('requires ordered sections and actual acceptance text outside comments and code samples', () => {
  const page = productPage('task', '一级功能模块')
  const result = run({
    [feature]: page.replace('## 功能定位', '## 功能清单')
      .replace('## 验收标准\n内容', '## 验收标准\n<!-- 内容 -->\n```md\n例子\n```\n[返回](../README.md)')
  })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('二级标题须依次')
  expect(result.stderr).toContain('验收标准 缺少正文')
})

it('checks feature ownership, index rows and map links independently', () => {
  const result = run({
    'frontend/feature-extra/index.ts': '',
    [design + 'features/extra.md']: '# 新功能',
    [design + 'README.md']: designIndex.replace(rowFor('task'), rowFor('bot')),
    [design + 'information-architecture.md']: names.slice(1).map(rowFor).join('\n')
  })
  expect(result.status).toBe(1)
  for (const error of ['新增功能目录', '功能页未在', '重复登记', '分组、名称或入口不匹配', '功能地图未收录']) {
    expect(result.stderr).toContain(error)
  }
})

it('rejects a missing module row even if a link elsewhere in the map still works', () => {
  const result = run({
    [design + 'information-architecture.md']: ['## 功能地图', ...names.slice(1, 5).map(rowFor),
      rowFor('bot'), '## 关联', ...names.map(rowFor)].join('\n')
  })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('一级模块名称或入口不匹配 ' + feature)
  expect(result.stderr).toContain('重复登记 docs/design/features/bot.md')
})
