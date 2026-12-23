import { readFileSync, writeFileSync } from 'node:fs'
import ts from 'typescript'

const source = 'contracts/events/internal/agent-events.ts'
const file = ts.createSourceFile(source, readFileSync(source, 'utf8'), ts.ScriptTarget.Latest)
const union = file.statements.find(node => ts.isTypeAliasDeclaration(node) && node.name.text === 'AgentEvent').type
const rows = union.types.map(variant => {
  const name = variant.members.find(field => field.name.text === 'type').type.literal.text
  const fields = variant.members.filter(field => field.name.text !== 'type').map(field => {
    const type = field.type.getText(file).replace(/(?<!\{)\n\s+readonly/g, ', readonly').replace(/\s+/g, ' ').replaceAll('|', '\\|')
    return `\`${field.name.text}${field.questionToken ? '?' : ''}: ${type}\``
  })
  return `| \`${name}\` | ${fields.join('、')} |`
})
const path = 'docs/protocol/agent-event-schema.md'
const current = readFileSync(path, 'utf8')
const table = ['<!-- AgentEvent -->', '| 事件 | 字段 |', '| --- | --- |', ...rows, '<!-- /AgentEvent -->'].join('\n')
const marker = /<!-- AgentEvent -->[^]*?<!-- \/AgentEvent -->/
if (!marker.test(current)) throw Error('Missing AgentEvent table markers')
const next = current.replace(marker, table)
if (process.argv.includes('--write')) writeFileSync(path, next)
else if (next !== current) throw Error('Run node scripts/agent-event-table.mjs --write')
