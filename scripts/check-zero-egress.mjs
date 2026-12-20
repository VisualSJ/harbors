import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCAN_EXTENSIONS = new Set(['.html', '.htm', '.js', '.mjs', '.cjs', '.css'])

const FORBIDDEN_CDN_HOSTS = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'esm.sh',
  'cdn.skypack.dev',
  'use.typekit.net',
  'ajax.googleapis.com',
  'kit.fontawesome.com',
  'maxcdn.bootstrapcdn.com',
  'stackpath.bootstrapcdn.com',
  'www.googletagmanager.com',
  'www.google-analytics.com'
]

const FORBIDDEN_CDN_RE = new RegExp(
  `(?:https?:)?//(?:${FORBIDDEN_CDN_HOSTS.map((h) => h.replaceAll('.', '\\.')).join('|')})(?=[/"'\\s\\)\\x60<>]|$)`,
  'gi'
)

function toPosix(p) {
  return String(p).replaceAll('\\', '/')
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

function collectFiles(rootDir) {
  if (!existsSync(rootDir)) return []
  const out = []
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && SCAN_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        out.push(full)
      }
    }
  }
  walk(rootDir)
  out.sort()
  return out
}

function scanHtml(relFile, content, violations) {
  // 1. External <script src="http(s)://..." or "//...">
  for (const m of content.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1] ?? ''
    const body = (m[2] ?? '').trim()
    const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs)
    if (srcMatch) {
      const src = srcMatch[1].trim()
      if (/^(?:https?:)?\/\//i.test(src)) {
        violations.push({ file: relFile, rule: 'html-external-script', detail: src })
      }
    } else if (body.length > 0) {
      const typeMatch = /\btype\s*=\s*["']([^"']+)["']/i.exec(attrs)
      const scriptType = (typeMatch?.[1] ?? '').trim().toLowerCase()
      if (scriptType !== 'application/json' && scriptType !== 'importmap') {
        violations.push({
          file: relFile,
          rule: 'html-inline-script',
          detail: body.slice(0, 80)
        })
      }
    }
  }

  // 2. External <link href="http(s)://..." or "//...">
  for (const m of content.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    const href = (m[1] ?? '').trim()
    if (/^(?:https?:)?\/\//i.test(href)) {
      violations.push({ file: relFile, rule: 'html-external-link', detail: href })
    }
  }

  // 3. External media/frame/embed tags
  for (const m of content.matchAll(
    /<(?:img|source|video|audio|iframe|embed|object)\b[^>]*\b(?:src|data)\s*=\s*["']([^"']+)["'][^>]*>/gi
  )) {
    const src = (m[1] ?? '').trim()
    if (/^(?:https?:)?\/\//i.test(src)) {
      violations.push({ file: relFile, rule: 'html-external-media', detail: src })
    }
  }

  // 4. Inline <style> external @import or url()
  for (const m of content.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    scanCss(relFile, m[1] ?? '', violations)
  }

  // 5. Known third-party CDN/font hosts anywhere in HTML
  for (const m of content.matchAll(FORBIDDEN_CDN_RE)) {
    violations.push({ file: relFile, rule: 'forbidden-cdn-host', detail: m[0] })
  }
}

function scanCss(relFile, content, violations) {
  const cleaned = stripCssComments(content)

  // 1. @import url("http...") or @import "http..."
  for (const m of cleaned.matchAll(
    /@import\s+(?:url\(\s*)?["']?((?:https?:)?\/\/[^"'\s\)]+)["']?\s*\)?/gi
  )) {
    violations.push({ file: relFile, rule: 'css-external-import', detail: m[1] })
  }

  // 2. url("http...") or url(//...)
  for (const m of cleaned.matchAll(/url\(\s*["']?((?:https?:)?\/\/[^"'\s\)]+)["']?\s*\)/gi)) {
    violations.push({ file: relFile, rule: 'css-external-url', detail: m[1] })
  }

  // 3. Known third-party CDN/font hosts
  for (const m of cleaned.matchAll(FORBIDDEN_CDN_RE)) {
    violations.push({ file: relFile, rule: 'forbidden-cdn-host', detail: m[0] })
  }
}

function scanJs(relFile, content, violations) {
  // 1. Dynamic external ES import("https://...") or import("//...")
  for (const m of content.matchAll(/\bimport\s*\(\s*["'`]((?:https?:)?\/\/[^"'`\s]+)["'`]\s*\)/gi)) {
    violations.push({ file: relFile, rule: 'js-external-import', detail: m[1] })
  }

  // 2. Known third-party CDN / font / telemetry hosts
  for (const m of content.matchAll(FORBIDDEN_CDN_RE)) {
    violations.push({ file: relFile, rule: 'forbidden-cdn-host', detail: m[0] })
  }

  // 3. Injected external script/stylesheet tag literals
  for (const m of content.matchAll(
    /<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']((?:https?:)?\/\/[^"']+)["']/gi
  )) {
    violations.push({ file: relFile, rule: 'js-external-tag', detail: m[1] })
  }
}

export function scanFrontendDistForEgress(distDir) {
  const resolvedDist = resolve(distDir)
  const violations = []
  if (!existsSync(resolvedDist)) {
    return {
      ok: false,
      distDir: resolvedDist,
      scannedFiles: [],
      violations: [{ file: '.', rule: 'dist-missing', detail: `Missing build output: ${resolvedDist}` }]
    }
  }

  const files = collectFiles(resolvedDist)
  const scannedFiles = files.map((f) => toPosix(relative(resolvedDist, f)))
  if (files.length === 0) {
    return {
      ok: false,
      distDir: resolvedDist,
      scannedFiles,
      violations: [{ file: '.', rule: 'dist-empty', detail: 'No HTML/JS/CSS files found in dist' }]
    }
  }

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    const relFile = scannedFiles[i]
    const ext = extname(file).toLowerCase()
    const content = readFileSync(file, 'utf8')
    if (ext === '.html' || ext === '.htm') {
      scanHtml(relFile, content, violations)
    } else if (ext === '.css') {
      scanCss(relFile, content, violations)
    } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      scanJs(relFile, content, violations)
    }
  }

  return {
    ok: violations.length === 0,
    distDir: resolvedDist,
    scannedFiles,
    violations
  }
}

export function runZeroEgressStaticSelfTest() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'hb-zero-egress-selftest-'))
  try {
    const cases = [
      {
        name: 'html-external-script',
        file: 'index.html',
        content: '<!doctype html><html><head><script src="https://cdn.jsdelivr.net/npm/x.js"></script></head></html>',
        expectedRule: 'html-external-script'
      },
      {
        name: 'html-external-stylesheet',
        file: 'index.html',
        content: '<!doctype html><html><head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter"></head></html>',
        expectedRule: 'html-external-link'
      },
      {
        name: 'html-inline-script',
        file: 'index.html',
        content: '<!doctype html><html><head><script>window.x=1</script></head></html>',
        expectedRule: 'html-inline-script'
      },
      {
        name: 'html-external-img',
        file: 'index.html',
        content: '<!doctype html><html><body><img src="https://evil.example/pixel.png"></body></html>',
        expectedRule: 'html-external-media'
      },
      {
        name: 'css-external-import',
        file: 'assets/app.css',
        content: '@import url("https://fonts.googleapis.com/css2?family=JetBrains+Mono"); body { color: inherit; }',
        expectedRule: 'css-external-import'
      },
      {
        name: 'css-external-font-url',
        file: 'assets/app.css',
        content: '@font-face { font-family: X; src: url("https://fonts.gstatic.com/s/x.woff2"); }',
        expectedRule: 'css-external-url'
      },
      {
        name: 'js-external-cdn-import',
        file: 'assets/app.js',
        content: 'export async function load(){ return import("https://esm.sh/malicious@1.0.0") }',
        expectedRule: 'js-external-import'
      },
      {
        name: 'js-forbidden-cdn-host',
        file: 'assets/app.js',
        content: 'const font = "https://unpkg.com/bad-pkg/style.css"; console.log(font);',
        expectedRule: 'forbidden-cdn-host'
      }
    ]

    const failures = []
    for (const testCase of cases) {
      const caseDir = join(tempRoot, testCase.name)
      mkdirSync(join(caseDir, 'assets'), { recursive: true })
      writeFileSync(join(caseDir, testCase.file), testCase.content, 'utf8')
      const result = scanFrontendDistForEgress(caseDir)
      if (result.ok || !result.violations.some((v) => v.rule === testCase.expectedRule)) {
        failures.push(
          `Negative self-test "${testCase.name}" failed to detect rule "${testCase.expectedRule}" (got: ${JSON.stringify(result.violations)})`
        )
      }
    }

    return { ok: failures.length === 0, testedCases: cases.length, failures }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

export function runZeroEgressStaticCheck(distDir = resolve(process.cwd(), 'frontend', 'dist')) {
  const selfTest = runZeroEgressStaticSelfTest()
  const scan = scanFrontendDistForEgress(distDir)
  return {
    ok: selfTest.ok && scan.ok,
    selfTest,
    scan
  }
}

function isExecutedDirectly() {
  const entryArg = process.argv[1]
  if (!entryArg) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entryArg)
  } catch {
    return false
  }
}

if (isExecutedDirectly()) {
  const targetDir = process.argv[2] ? resolve(process.argv[2]) : resolve(process.cwd(), 'frontend', 'dist')
  const result = runZeroEgressStaticCheck(targetDir)
  console.log(`\n=== Zero-Egress Static Bundle Scanner ===`)
  console.log(`Negative self-tests: ${result.selfTest.testedCases} cases (${result.selfTest.ok ? 'PASSED' : 'FAILED'})`)
  console.log(`Scanned dist (${result.scan.distDir}): ${result.scan.scannedFiles.length} files, violations=${result.scan.violations.length}`)
  if (!result.selfTest.ok) {
    for (const err of result.selfTest.failures) console.error(`  [SELF-TEST ERROR] ${err}`)
  }
  if (!result.scan.ok) {
    for (const v of result.scan.violations) {
      console.error(`  [VIOLATION] ${v.file} (${v.rule}): ${v.detail}`)
    }
  }
  if (result.ok) {
    console.log('Status: PASSED')
    process.exitCode = 0
  } else {
    console.error('Status: FAILED')
    process.exitCode = 1
  }
}
