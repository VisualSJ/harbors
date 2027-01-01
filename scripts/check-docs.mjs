import { readdirSync, readFileSync, statSync } from 'node:fs'
import { posix as path } from 'node:path'
import { checkProductDocs } from './product-docs.mjs'
import { parseMarkdown } from './docs-markdown.mjs'

const rootPages = ['README.md', 'README.zh-CN.md', 'AGENTS.md', 'RELEASING.md']
const home = 'docs/README.md'
const sections = ['architecture', 'design', 'protocol', 'security', 'guides', 'adr', 'roadmap']
const adrIndex = 'docs/adr/README.md'
const pages = new Map()
const problems = []
function report(file, message, line = 1) {
  problems.push(`${file}:${line}: ${message}`)
}

function inventory(dir) {
  const files = []
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const file = `${dir}/${item.name}`
    if (item.isDirectory()) files.push(...inventory(file))
    else if (item.isFile()) files.push(file)
  }
  return files
}

const files = inventory('docs')
const docs = files.filter(file => /\.md$/i.test(file))
for (const file of [...rootPages, ...docs]) {
  if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
    pages.set(file, parseMarkdown(readFileSync(file, 'utf8')))
  }
}
for (const file of [...rootPages, home, ...sections.map(name => `docs/${name}/README.md`),
  'docs/adr/TEMPLATE.md', 'docs/roadmap/specs/TEMPLATE.md']) {
  if (!pages.has(file)) report(file, '缺少必需的入口或模板')
}

// Check spelling even on case-insensitive hosts. Never follow links outside the checkout.
const directories = new Map()
function lookup(target) {
  let dir = '.'
  for (const part of target.split('/')) {
    if (part === '.' || !part) continue
    if (part === '..') return
    if (!directories.has(dir)) {
      directories.set(dir, new Map(readdirSync(dir, { withFileTypes: true }).map(d => [d.name, d])))
    }
    const entry = directories.get(dir).get(part)
    if (!entry || entry.isSymbolicLink()) return
    dir = path.join(dir, part)
    if (!entry.isDirectory()) return dir === target ? 'file' : undefined
  }
  return 'directory'
}

function checkLink(file, { url, line, image, label }) {
  if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(url)) return
  const fail = reason => report(file, `${reason} «${url}»`, line)
  let target, anchor
  try {
    const [before, fragment] = url.split(/#(.*)/)
    const name = decodeURIComponent(before.split('?')[0])
    if (image && !name) return fail('图片缺少路径')
    target = name ? path.join(name.startsWith('/') ? '.' : path.dirname(file), name) : file
    anchor = decodeURIComponent(fragment ?? '')
  } catch {
    return fail('无效的 URL 编码')
  }
  const type = lookup(target)
  if (!type || (image && type !== 'file')) return fail(image ? '找不到图片' : '找不到本地目标')
  if (type === 'directory') {
    const index = path.join(target, 'README.md')
    if (pages.has(index)) target = index
  }
  if (anchor && /\.md$/i.test(target)) {
    const page = pages.get(target) ?? parseMarkdown(readFileSync(target, 'utf8'))
    if (!page.anchors.has(anchor)) fail(`找不到 Markdown 锚点 #${anchor}`)
  }
  const id = label?.match(/^ADR-\d{4}\b/)?.[0]
  if (id && !target.startsWith(`docs/adr/${id}-`)) fail(`${id} 与链接目标不符`)
  return target
}

const targets = file => pages.get(file)?.targets ?? new Set()
const referenced = new Set()
for (const [file, page] of pages) {
  page.targets = new Set()
  for (const link of page.links) {
    link.target = checkLink(file, link)
    if (!link.target) continue
    referenced.add(link.target)
    if (!link.image) page.targets.add(link.target)
  }
}
for (const file of files) {
  if (/\.(?:png|jpe?g|webp|gif|svg|avif)$/i.test(file) && !referenced.has(file)) {
    report(file, '图片未被引用，请核实来源和用途')
  }
}

// Root shortcuts and mutually linked orphans must not hide a missing index entry.
for (const readme of rootPages.slice(0, 2)) {
  if (!targets(readme).has(home)) report(readme, `缺少知识库入口 ${home}`)
}
const reachable = new Set([home])
for (const file of reachable) {
  for (const target of targets(file)) {
    if (target.startsWith('docs/') && pages.has(target)) reachable.add(target)
  }
}
for (const file of docs) {
  if (file === home) continue
  if (!reachable.has(file)) report(file, `从 ${home} 不可达`)
  let parent = path.dirname(file)
  if (path.basename(file) === 'README.md') parent = path.dirname(parent)
  while (parent !== 'docs' && !pages.has(`${parent}/README.md`)) parent = path.dirname(parent)
  const owner = `${parent}/README.md`
  if (!targets(owner).has(file)) report(owner, `目录索引未收录 ${file}`)
}

const features = readdirSync('frontend', { withFileTypes: true })
  .filter(entry => entry.isDirectory() && entry.name.startsWith('feature-'))
  .map(entry => 'frontend/' + entry.name)
checkProductDocs(pages, features, report)

// Only inspect the ledger itself. Archived plans quote old IDs and states.
const backlog = 'docs/roadmap/backlog.md'
const requests = new Set()
for (const [i, row] of (pages.get(backlog)?.lines ?? []).entries()) {
  const id = row.match(/^\|\s*`?([PT]-[\w-]+)`?\s*\|/)?.[1]
  if (!id) continue
  if (!/^[PT]-\d{3}$/.test(id) || requests.has(id)) report(backlog, `需求编号格式错误或重复 ${id}`, i + 1)
  requests.add(id)
  // The description may itself contain pipes in command examples.
  const state = row.replace(/\|\s*$/, '').split(/(?<!\\)\|/).at(-2)?.trim().replaceAll('`', '')
  if (!['Inbox', 'Planned', 'Done', 'Rejected'].includes(state)) report(backlog, `${id} 需求状态无效`, i + 1)
}

const topic = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/
const record = /^(\d{4}-(?:0[1-9]|1[0-2]))-(?:([0-3]\d)-)?([a-z][a-z0-9-]*\.md)$/
const current = /^docs\/(?:design|architecture|protocol|security|guides)\/(?!.*\b(?:README|TEMPLATE)\.md$).+\.md$/
const ids = new Set()

function adrState(value) {
  return value?.match(/^(Proposed|Accepted|Deprecated|Superseded by)(?=$|[（。 ])/u)?.[1]
}

function checkAdr(file, page, status, header) {
  const match = path.basename(file).match(/^(ADR-\d{4})-(.+)$/)
  if (!match || !topic.test(match[2]) || match[1] === 'ADR-0000') return report(file, 'ADR 文件名应为 ADR-NNNN-<topic>.md')
  const id = match[1]
  if (ids.has(id)) report(file, `ADR 编号重复 ${id}`)
  ids.add(id)
  if (header.match(/^# (ADR-\d{4})[ :：]/)?.[1] !== id) report(file, `标题应以 ${id} 开头`)
  const date = header.match(/^- \*\*日期\*\*[:：]?\s*(\d{4}-\d\d-\d\d)\s*$/m)?.[1]
  if (!date || !validDate(date)) report(file, 'ADR 日期应为 YYYY-MM-DD')
  const state = adrState(status)
  if (!state) report(file, 'ADR 状态无效')

  const index = pages.get(adrIndex)
  const rows = index?.lines.filter(line => line.replace(/^\|\s*/, '').startsWith(`[${id}](`)) ?? []
  if (rows.length !== 1) return report(adrIndex, `应为 ${id} 登记且仅登记一行`)
  const [, , , indexedStatus, indexedDate] = rows[0].split('|').map(cell => cell.trim())
  const line = index.lines.indexOf(rows[0]) + 1
  const primary = index.links.find(link => link.line === line)
  if (primary?.target !== file || !state || adrState(indexedStatus) !== state || date !== indexedDate) {
    report(adrIndex, `${id} 的路径、状态或日期与记录不一致`, line)
  }
  const replacement = value => value?.match(/(?:Superseded by|部分条款由)\s*\[(ADR-\d{4})\]\(/)?.[1]
  const next = replacement(status)
  if (next !== replacement(indexedStatus) || (/Superseded|取代/.test(status) && !next)) {
    report(file, '替代关系须在状态与索引中链接同一条新 ADR')
  }
  if (next) {
    const successor = page.links.find(link => link.label === next)?.target
    if (!successor || next <= id || !targets(successor).has(file)) report(file, `替代决策 ${next} 须为后续 ADR 并回链 ${id}`)
  }
}

function validDate(date) {
  const time = Date.parse(date)
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(date)
}

for (const file of docs) {
  const name = path.basename(file)
  if (name === 'README.md' || name === 'TEMPLATE.md') continue
  const adr = file.startsWith('docs/adr/')
  const archive = file.startsWith('docs/roadmap/archive/')
  const spec = file.startsWith('docs/roadmap/specs/')
  if (!adr && !archive && !spec) {
    if (!topic.test(name)) report(file, '文档名应为小写短横线格式')
    continue
  }
  const page = pages.get(file)
  // Only the metadata above the first section describes the record today.
  const end = page.lines.findIndex(line => /^ {0,3}#{2,6}\s/.test(line))
  const header = page.lines.slice(0, end < 0 ? undefined : end).join('\n')
  const states = [...header.matchAll(/^- \*\*状态\*\*[:：]?[ \t]*(.+)$/gm)]
  if (states.length > 1) report(file, '页首只能有一个状态字段')
  const status = states[0]?.[1].replaceAll('`', '').trim() ?? ''
  if (!spec && !page.links.some(link => (end < 0 || link.line <= end) && !link.image && current.test(link.target))) {
    report(file, '页首缺少现行文档回链')
  }
  if (adr) {
    checkAdr(file, page, status, header)
  } else {
    const parts = name.match(record)
    if (!parts || !topic.test(parts[3]) || (parts[2] && (spec || !validDate(`${parts[1]}-${parts[2]}`)))) {
      report(file, '方案或归档文件名应为 YYYY-MM-<topic>.md，历史审核可含日')
    }
    const allowed = archive ? ['Archived'] : ['Draft', 'Approved', 'In Progress']
    if (!allowed.includes(status.split(/[（·]/)[0].trim())) report(file, `状态应为 ${allowed.join(' / ')}`)
  }
}

if (problems.length) {
  console.error(problems.join('\n'))
  process.exitCode = 1
} else {
  console.log(`[check:docs] 通过 · ${pages.size} 页，${ids.size} 条 ADR，${referenced.size} 个本地目标`)
}
