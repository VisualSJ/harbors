import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'

const rootDir = resolve(process.cwd())
const frontendDir = join(rootDir, 'frontend')

function walkTsFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    if (name === 'dist' || name === 'node_modules') continue
    const full = join(dir, name)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      out.push(...walkTsFiles(full))
    } else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name)) {
      out.push(full)
    }
  }
  return out
}

function lineOf(sourceFile, pos) {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1
}

const errors = []

for (const file of walkTsFiles(frontendDir)) {
  const rel = relative(rootDir, file).replaceAll('\\', '/')
  const content = readFileSync(file, 'utf8')
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true, kind)

  const allowRawWorkbenchOpen =
    rel.startsWith('frontend/workbench/') || rel === 'frontend/app-shell/internal/session-navigation.ts'

  function visit(node) {
    // 1. Forbid raw tools.openSession(...) outside workbench & unified session-navigation layer.
    if (
      !allowRawWorkbenchOpen &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'openSession' &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'tools'
    ) {
      errors.push(
        `${rel}:${lineOf(sf, node.getStart(sf))} raw tools.openSession(...) is forbidden outside unified session navigation; use requestOpenSession or handle tools.openSessionOutcome(...) explicitly.`
      )
    }

    // 2. Forbid discarding the OpenSessionOutcome returned by openSessionOutcome(...).
    if (
      ts.isExpressionStatement(node) &&
      ts.isCallExpression(node.expression) &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      node.expression.expression.name.text === 'openSessionOutcome'
    ) {
      errors.push(
        `${rel}:${lineOf(sf, node.getStart(sf))} return value of openSessionOutcome(...) must be inspected, not discarded.`
      )
    }

    // 3. Ensure AppShell pageShellSlots.navigation.open delegates to a ref-backed stable handler
    // instead of an inline closure referencing sessionsById or openPageSession directly.
    if (
      rel === 'frontend/app-shell/internal/AppShell.tsx' &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'pageShellSlots' &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      const navProp = node.initializer.properties.find(
        (prop) => ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'navigation'
      )
      if (navProp && ts.isPropertyAssignment(navProp) && ts.isObjectLiteralExpression(navProp.initializer)) {
        const openProp = navProp.initializer.properties.find(
          (prop) =>
            (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) &&
            ts.isIdentifier(prop.name) &&
            prop.name.text === 'open'
        )
        if (openProp) {
          const isInlineFn =
            ts.isMethodDeclaration(openProp) ||
            (ts.isPropertyAssignment(openProp) &&
              (ts.isArrowFunction(openProp.initializer) || ts.isFunctionExpression(openProp.initializer)))
          if (isInlineFn) {
            errors.push(
              `${rel}:${lineOf(sf, openProp.getStart(sf))} pageShellSlots.navigation.open must delegate to a ref-backed stable callback (e.g. openPageNavigation), not an inline closure.`
            )
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
}

if (errors.length > 0) {
  console.error('[check-frontend-async] FAILED:')
  for (const err of errors) console.error(`  - ${err}`)
  process.exitCode = 1
} else {
  console.log('[check-frontend-async] PASSED')
}
