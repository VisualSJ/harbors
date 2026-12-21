import { execFileSync } from 'node:child_process'

const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], {
  encoding: 'utf8', maxBuffer: 16 * 1024 * 1024
})
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--base')) throw Error('Usage: pnpm review:tests --base <ref>')
const ref = git('rev-parse', '--verify', '--end-of-options', (args[1] ?? 'main') + '^{commit}').trim()
const base = git('merge-base', ref, 'HEAD').trim()
const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames']
const changes = git(...diff, '--name-status', '-z', base, '--').split('\0')
const rules = [
  ['删除或改写用例', /^-\s*(?:it|test|describe|suite)\b/m],
  ['断言', /\b(?:expect|assert)\b|[.]to[A-Z]\w*\s*\(/],
  ['超时', /timeout|\bsetTimeout\b|}\s*,\s*[0-9][0-9_]*/i],
  ['重试', /\bretry\b|retryCount|retries/i],
  ['跳过或聚焦', /\b(skip|skipIf|runIf|todo|only|allowOnly|passWithNoTests)\b/],
  ['覆盖范围', /\b(include|exclude|coverage|sources|all|perFile)\b|istanbul ignore|[.]test[.]/],
  ['阈值', /\b(thresholds|lines|branches|functions|statements|limit)\b/]
]
console.log('### 测试保护变化（仅供评审）\n')
console.log('比较基线 `' + base.slice(0, 12) + '`。请核对原保护行为、变更理由与替代证据。\n')
let count = 0
for (let i = 0; i < changes.length - 1; i += 2) {
  const status = changes[i]
  const file = changes[i + 1]
  const gate = /^(vitest[.]config[.]ts|[.]dependency-cruiser[.]cjs|package[.]json|[.]github\/workflows\/|scripts\/.*(test|retry)|tests\/(vitest|main-patterns|run-|tsconfig))/.test(file)
  if (!gate && !file.startsWith('tests/')) continue
  const patch = git(...diff, '-U0', base, '--', file)
  const lines = patch.split('\n').filter(line => /^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line)).join('\n')
  const flags = rules.filter(([, pattern]) => pattern.test(lines)).map(([name]) => name)
  if (file === 'tests/vitest.main.ts' && /[.]tsx?['"]/.test(lines) && !flags.includes('覆盖范围')) flags.push('覆盖范围')
  if (gate) flags.unshift('门禁配置或脚本')
  if (status === 'D') flags.unshift('删除文件')
  // Never render PR-supplied source text or Markdown from filenames.
  const path = file.replace(/[^a-zA-Z0-9_./-]/g, '_')
  console.log('- `' + path + '` ' + (flags.join('、') || '测试相关变动'))
  count++
}
if (!count) console.log('未发现已跟踪的测试或门禁文件变化。')
