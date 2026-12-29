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
  function visit(node) {
    if (ts.isJsxAttribute(node) && /^(src|srcSet|poster)$/.test(node.name.getText(source))) {
      const tag = node.parent.parent.tagName.getText(source)
      const attr = node.initializer
      const value = attr && ts.isJsxExpression(attr) ? attr.expression : attr
      if (/^(img|video|audio|source|track)$/.test(tag) && value &&
          (ts.isStringLiteralLike(value) || ts.isTemplateExpression(value))) {
        report(node, 'Import static assets or use useResource for dynamic media')
      }
    }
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
