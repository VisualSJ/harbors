// Source paths identify review candidates, not proof that user-visible behavior changed.
export const productDocs = [
  ['features/task.md', ['frontend/feature-task/', 'frontend/state-tasks/', 'core/task/']],
  ['features/bot.md', ['frontend/feature-bot/', 'frontend/state-bots/', 'core/bot/']],
  ['features/project.md', ['frontend/state-workspaces/', 'frontend/app-shell/internal/Project', 'frontend/app-shell/internal/project-', 'core/workspace/']],
  ['features/agents.md', ['frontend/feature-agent/', 'frontend/state-agents/', 'agent-adapters/']],
  ['features/settings.md', ['frontend/feature-settings/', 'frontend/feature-developer/', 'frontend/state-settings/']],
  ['workbench.md', ['frontend/workbench/', 'frontend/app-shell/']],
  ['features/agent-chat.md', ['frontend/feature-agent-chat/', 'frontend/agent-ui/', 'core/agent-supervisor/']],
  ['features/terminal.md', ['frontend/feature-terminal/', 'frontend/state-terminals/', 'pty/']],
  ['features/multi-host.md', ['frontend/feature-connection/', 'frontend/state-connection/', 'hub/']],
  ['features/worker.md', ['core/worker/']]
].map(([file, sources]) => ({ file: 'docs/design/' + file, sources }))

const headings = ['功能定位', '功能清单', '页面与操作入口', '核心业务流程',
  '数据归属与状态变化', '与其他模块的关系', '异常与权限边界', '验收标准']
const index = 'docs/design/README.md'
const map = 'docs/design/information-architecture.md'

export function checkProductDocs(pages, features, report) {
  const registered = new Set(productDocs.map(doc => doc.file))
  const featurePaths = new Set(features.map(feature => feature + '/'))
  for (const { sources } of productDocs) {
    for (const prefix of sources) {
      if (prefix.startsWith('frontend/feature-') && !featurePaths.has(prefix)) {
        report('scripts/product-docs.mjs', '失效的功能目录 ' + prefix)
      }
    }
  }
  for (const feature of features) {
    if (!productDocs.some(doc => doc.sources.includes(feature + '/'))) {
      report(feature, '新增功能目录须在 scripts/product-docs.mjs 登记设计归属')
    }
  }
  for (const file of pages.keys()) {
    if (file.startsWith('docs/design/features/') && !registered.has(file)) {
      report(file, '功能页未在 scripts/product-docs.mjs 登记')
    }
  }

  // Only the first column declares a module. Inline cross-references are not declarations.
  const rows = new Map()
  const home = pages.get(index)
  let group
  for (const [i, line] of (home?.lines ?? []).entries()) {
    if (/^## /.test(line)) group = line.match(/(一级功能模块|跨模块核心能力)$/)?.[1]
    if (!group || !/^\|\s*\[/.test(line)) continue
    const link = home.links.find(l => l.line === i + 1 && !l.image)
    if (!registered.has(link?.target)) report(index, '索引首列须链接已登记的功能页', i + 1)
    else if (rows.has(link.target)) report(index, '重复登记 ' + link.target, i + 1)
    else rows.set(link.target, { group, label: link.label })
  }

  const modules = new Map()
  const catalog = pages.get(map)
  let inTable = false
  for (const [i, line] of (catalog?.lines ?? []).entries()) {
    if (line.startsWith('## ')) inTable = line.trim() === '## 功能地图'
    if (!inTable || !/^\|\s*\[/.test(line)) continue
    const link = catalog.links.find(l => l.line === i + 1 && !l.image)
    if (!link || rows.get(link.target)?.group !== '一级功能模块') report(map, '功能地图首列须为一级模块', i + 1)
    else if (modules.has(link.target)) report(map, '重复登记 ' + link.target, i + 1)
    else modules.set(link.target, link.label)
  }

  const names = new Set()
  for (const { file } of productDocs) {
    const page = pages.get(file)
    if (!page) {
      report(file, '缺少已登记的功能页')
      continue
    }
    const title = page.lines.find(line => line.startsWith('# '))?.slice(2).trim()
    if (!title || names.has(title)) report(file, '缺少或重复的功能名称')
    names.add(title)
    const row = rows.get(file)
    const group = page.lines.find(line => line.startsWith('[产品设计]'))?.split(' / ')[1]
    if (group === '一级功能模块' || group === '跨模块核心能力') {
      if (row?.group !== group || row.label !== title) report(index, '分组、名称或入口不匹配 ' + file)
    } else if (!group?.endsWith('的子功能') || row) {
      report(file, '检查页首产品分类与索引登记')
    }
    if (group === '一级功能模块' && modules.get(file) !== title) report(map, '一级模块名称或入口不匹配 ' + file)
    if (!catalog?.targets.has(file)) report(map, '功能地图未收录 ' + file)

    const sections = []
    for (const [i, line] of page.lines.entries()) {
      const match = line.match(/^ {0,3}##\s+(.+?)\s*$/)
      if (match) sections.push({ name: match[1], line: i + 1, filled: false })
      else if (sections.length && !/^\s*#/.test(line) &&
        /[\p{L}\p{N}]/u.test(line.replace(/\[[^\]]*\]\([^)]*\)/g, ''))) {
        sections.at(-1).filled = true
      }
    }
    if (sections.length !== headings.length || sections.some((s, i) => s.name !== headings[i])) {
      report(file, '二级标题须依次为 ' + headings.join('、'))
    }
    for (const section of sections) {
      if (!section.filled) report(file, section.name + ' 缺少正文', section.line)
    }
  }
}
