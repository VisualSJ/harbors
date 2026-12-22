const types = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert']
const pattern = new RegExp(
  '^(?:' + types.join('|') + String.raw`)(?:\([^()\s]+\))?!?: \S.*$`,
  'u'
)

if (!pattern.test(process.argv[2] ?? '')) {
  console.error('::error::Use "type(scope): summary" or "type: summary". Example: fix(nodes): 修复重连后工作台误报未授权')
  console.error('Allowed types: ' + types.join(', '))
  process.exitCode = 1
}
