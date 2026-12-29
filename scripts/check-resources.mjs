import { globSync, readFileSync } from 'node:fs'
import ts from 'typescript'

const errors = []
const paths = globSync('frontend/**/*.{ts,tsx}', {
  exclude: ['frontend/node_modules/**', 'frontend/dist*/**', 'frontend/vendor/**', '**/*.d.ts']
})
for (const path of paths) {
  const file = path.replaceAll('\\', '/')
  const source = ts.createSourceFile(file, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
  const transport = file.startsWith('frontend/protocol-client/')
  const report = (node, message) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
    errors.push(file + ':' + (line + 1) + ' ' + message)
  }
  // Resolve file-local constants as well as literals written directly in JSX.
  const constants = new Map()
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue
    for (const decl of statement.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) constants.set(decl.name.text, decl.initializer)
    }
  }
  function unmanaged(value, depth = 0) {
    if (!value || depth > 8) return false
    if (ts.isStringLiteralLike(value) || ts.isTemplateExpression(value)) return true
    if (ts.isIdentifier(value)) return unmanaged(constants.get(value.text), depth + 1)
    if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value)) return unmanaged(value.expression, depth + 1)
    if (ts.isConditionalExpression(value)) return unmanaged(value.whenTrue, depth + 1) || unmanaged(value.whenFalse, depth + 1)
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken)
      return unmanaged(value.left, depth + 1) || unmanaged(value.right, depth + 1)
    return false
  }
  function visit(node) {
    if (ts.isJsxAttribute(node) && /^(src|srcSet|poster)$/.test(node.name.getText(source))) {
      const tag = node.parent.parent.tagName.getText(source)
      const attr = node.initializer
      const value = attr && ts.isJsxExpression(attr) ? attr.expression : attr
      if (/^(img|video|audio|source|track)$/.test(tag) && unmanaged(value)) {
        report(node, 'Import static assets or use useResource for dynamic media')
      }
    }
    if (!transport && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) && /^(src|srcset|poster)$/.test(node.left.name.text) &&
        unmanaged(node.right)) report(node, 'Use a bundled asset or a managed media URL')
    if (!transport && ts.isCallExpression(node)) {
      const call = node.expression.getText(source)
      if (/^(?:(?:window|globalThis)\.)?fetch$/.test(call)) report(node, 'Use protocol-client for network access')
      if (/^(?:(?:window|globalThis)\.)?URL\.(create|revoke)ObjectURL$/.test(call) &&
          file !== 'frontend/markdown-renderer/internal/media-url.ts') {
        report(node, 'Use useResource for Blob URL lifetime')
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

// Both CSS and the logo must work without a base URL in the sandbox.
const dir = 'frontend/dist/workbench'
const css = readFileSync(dir + '/app.css', 'utf8')
for (const match of css.matchAll(/url\(\s*["']?([^"')\s]+)/gi)) {
  if (!/^(data:|#)/i.test(match[1])) errors.push('Workbench CSS has an external URL ' + match[1].slice(0, 100))
}
const js = readFileSync(dir + '/app.js', 'utf8')
if (js.includes('./favicon.svg') || !js.includes('data:image/svg+xml')) errors.push('Workbench mark must be embedded')
if (errors.length) throw Error(errors.join('\n'))
console.log('[check-resources] Passed (' + paths.length + ' files and workbench assets)')
