export type SyntaxLanguage =
  | 'ts'
  | 'json'
  | 'python'
  | 'go'
  | 'rust'
  | 'shell'
  | 'markup'
  | 'css'
  | 'yaml'
  | 'toml'
  | 'sql'
  | 'markdown'
  | 'c'
  | 'diff'
  | 'plain'

export type SyntaxTokenKind =
  | 'plain'
  | 'keyword'
  | 'string'
  | 'comment'
  | 'number'
  | 'function'
  | 'type'

export interface SyntaxToken {
  readonly kind: SyntaxTokenKind
  readonly text: string
}

export type DiffLineKind = 'normal' | 'add' | 'del' | 'hunk' | 'meta'

export interface HighlightedCodeLine {
  readonly lineNumber: number
  readonly diffKind: DiffLineKind
  readonly tokens: readonly SyntaxToken[]
}

const MAX_TOKENIZE_CHARS = 512 * 1024

const EXT_TO_LANG: Readonly<Record<string, SyntaxLanguage>> = Object.freeze({
  '.ts': 'ts',
  '.tsx': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.js': 'ts',
  '.jsx': 'ts',
  '.mjs': 'ts',
  '.cjs': 'ts',
  '.json': 'json',
  '.jsonl': 'json',
  '.map': 'json',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.html': 'markup',
  '.htm': 'markup',
  '.xml': 'markup',
  '.svg': 'markup',
  '.vue': 'markup',
  '.svelte': 'markup',
  '.css': 'css',
  '.scss': 'css',
  '.less': 'css',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.sql': 'sql',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.diff': 'diff',
  '.patch': 'diff',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'c',
  '.hpp': 'c',
  '.java': 'c',
  '.kt': 'c',
  '.swift': 'c',
  '.cs': 'c',
  '.php': 'c',
  '.rb': 'python',
  '.lua': 'python',
  '.scala': 'c',
  '.dart': 'c'
})

const TS_KEYWORDS = new Set([
  'import', 'export', 'from', 'const', 'let', 'var', 'function', 'return', 'if', 'else',
  'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'default', 'async', 'await',
  'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends', 'implements', 'interface',
  'type', 'enum', 'readonly', 'public', 'private', 'protected', 'static', 'override', 'abstract',
  'as', 'satisfies', 'keyof', 'typeof', 'instanceof', 'in', 'of', 'void', 'delete', 'yield',
  'declare', 'namespace', 'module', 'infer', 'is', 'super', 'this'
])
const TS_LITERALS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity'])
const TS_BUILTIN_TYPES = new Set([
  'string', 'number', 'boolean', 'bigint', 'symbol', 'unknown', 'any', 'never', 'object'
])

const PY_KEYWORDS = new Set([
  'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'try', 'except', 'finally',
  'raise', 'with', 'as', 'import', 'from', 'pass', 'break', 'continue', 'lambda', 'yield',
  'async', 'await', 'in', 'is', 'not', 'and', 'or', 'global', 'nonlocal', 'assert', 'del',
  'match', 'case', 'end', 'do', 'then', 'elsif', 'unless', 'module', 'require', 'local'
])
const PY_LITERALS = new Set(['True', 'False', 'None', 'nil', 'true', 'false', 'self', 'cls'])

const GO_KEYWORDS = new Set([
  'package', 'import', 'func', 'var', 'const', 'type', 'struct', 'interface', 'map', 'chan',
  'go', 'defer', 'select', 'return', 'if', 'else', 'switch', 'case', 'default', 'for', 'range',
  'break', 'continue', 'fallthrough', 'goto'
])
const GO_LITERALS = new Set(['true', 'false', 'nil', 'iota'])
const GO_TYPES = new Set([
  'string', 'bool', 'byte', 'rune', 'error', 'any', 'int', 'int8', 'int16', 'int32', 'int64',
  'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'float32', 'float64', 'complex64', 'complex128'
])

const RUST_KEYWORDS = new Set([
  'fn', 'let', 'mut', 'pub', 'mod', 'use', 'crate', 'super', 'self', 'Self', 'struct', 'enum',
  'trait', 'impl', 'type', 'const', 'static', 'where', 'for', 'in', 'loop', 'while', 'if',
  'else', 'match', 'return', 'break', 'continue', 'async', 'await', 'move', 'ref', 'unsafe',
  'extern', 'dyn', 'as', 'box'
])
const RUST_LITERALS = new Set(['true', 'false', 'None', 'Some', 'Ok', 'Err'])
const RUST_TYPES = new Set([
  'str', 'String', 'Vec', 'Option', 'Result', 'Box', 'Rc', 'Arc', 'bool', 'char', 'usize', 'isize',
  'u8', 'u16', 'u32', 'u64', 'u128', 'i8', 'i16', 'i32', 'i64', 'i128', 'f32', 'f64'
])

const C_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue', 'return',
  'struct', 'class', 'enum', 'union', 'typedef', 'typename', 'template', 'namespace', 'using',
  'public', 'private', 'protected', 'virtual', 'override', 'final', 'static', 'const', 'constexpr',
  'volatile', 'inline', 'extern', 'sizeof', 'new', 'delete', 'try', 'catch', 'throw', 'throws',
  'import', 'package', 'extends', 'implements', 'interface', 'fun', 'val', 'var', 'let', 'guard',
  'defer', 'async', 'await', 'auto', 'void', 'signed', 'unsigned'
])
const C_LITERALS = new Set(['true', 'false', 'null', 'nullptr', 'nil', 'this', 'super'])
const C_TYPES = new Set([
  'int', 'long', 'short', 'char', 'float', 'double', 'bool', 'boolean', 'byte', 'size_t',
  'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t', 'int32_t', 'int64_t', 'String', 'Object'
])

const SHELL_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'case', 'esac', 'while', 'until',
  'function', 'return', 'exit', 'export', 'local', 'readonly', 'set', 'unset', 'source', 'shift',
  'FROM', 'RUN', 'CMD', 'COPY', 'ADD', 'ENV', 'WORKDIR', 'EXPOSE', 'ENTRYPOINT', 'ARG', 'USER', 'VOLUME'
])

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE',
  'ALTER', 'DROP', 'TABLE', 'INDEX', 'VIEW', 'TRIGGER', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER',
  'CROSS', 'ON', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'EXISTS', 'BETWEEN', 'LIKE',
  'GROUP', 'BY', 'ORDER', 'ASC', 'DESC', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'ALL', 'DISTINCT',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'UNIQUE',
  'CHECK', 'DEFAULT', 'BEGIN', 'COMMIT', 'ROLLBACK', 'TRANSACTION', 'PRAGMA', 'WITH', 'RETURNING'
])

export function detectSyntaxLanguage(fileName: string, contentSample = ''): SyntaxLanguage {
  const clean = (fileName.split(/[?#]/, 1)[0] ?? '').trim()
  const slash = clean.lastIndexOf('/')
  const base = slash >= 0 ? clean.slice(slash + 1) : clean
  if (/^Dockerfile(?:\..+)?$/i.test(base) || /^Makefile$/i.test(base)) return 'shell'
  const dot = base.lastIndexOf('.')
  const ext = dot >= 0 ? base.slice(dot).toLowerCase() : ''
  const mapped = EXT_TO_LANG[ext]
  if (mapped) return mapped
  if (
    contentSample.startsWith('diff --git ') ||
    (contentSample.startsWith('--- ') && contentSample.includes('\n+++ '))
  ) {
    return 'diff'
  }
  return 'plain'
}

function pushToken(out: SyntaxToken[], kind: SyntaxTokenKind, text: string): void {
  if (!text) return
  const prev = out[out.length - 1]
  if (prev && prev.kind === kind) {
    out[out.length - 1] = { kind, text: prev.text + text }
  } else {
    out.push({ kind, text })
  }
}

interface ScanState {
  blockComment: boolean
  tripleQuote: '"""' | "'''" | null
  templateString: boolean
  xmlComment: boolean
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch)
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch)
}

function tokenizeCodeLine(line: string, lang: SyntaxLanguage, state: ScanState): readonly SyntaxToken[] {
  if (!line) return []
  const tokens: SyntaxToken[] = []

  if (lang === 'plain') {
    return [{ kind: 'plain', text: line }]
  }

  if (lang === 'markdown') {
    if (/^\s{0,3}#{1,6}\s/.test(line)) return [{ kind: 'function', text: line }]
    if (/^\s{0,3}(?:`{3,}|~{3,})/.test(line)) return [{ kind: 'keyword', text: line }]
    if (/^\s{0,3}>\s?/.test(line)) return [{ kind: 'comment', text: line }]
    let i = 0
    while (i < line.length) {
      if (line[i] === '`') {
        const end = line.indexOf('`', i + 1)
        if (end !== -1) {
          pushToken(tokens, 'string', line.slice(i, end + 1))
          i = end + 1
          continue
        }
      }
      if (line.startsWith('**', i)) {
        const end = line.indexOf('**', i + 2)
        if (end !== -1) {
          pushToken(tokens, 'type', line.slice(i, end + 2))
          i = end + 2
          continue
        }
      }
      if ((line[i] === '!' && line[i + 1] === '[') || line[i] === '[') {
        const start = i
        const closeB = line.indexOf(']', i + 1)
        const closeP = closeB !== -1 && line[closeB + 1] === '(' ? line.indexOf(')', closeB + 2) : -1
        if (closeP !== -1) {
          pushToken(tokens, 'function', line.slice(start, closeB + 1))
          pushToken(tokens, 'string', line.slice(closeB + 1, closeP + 1))
          i = closeP + 1
          continue
        }
      }
      pushToken(tokens, 'plain', line[i]!)
      i++
    }
    return tokens
  }

  if (lang === 'markup') {
    let i = 0
    while (i < line.length) {
      if (state.xmlComment) {
        const end = line.indexOf('-->', i)
        if (end === -1) {
          pushToken(tokens, 'comment', line.slice(i))
          return tokens
        }
        pushToken(tokens, 'comment', line.slice(i, end + 3))
        state.xmlComment = false
        i = end + 3
        continue
      }
      if (line.startsWith('<!--', i)) {
        state.xmlComment = true
        continue
      }
      if (line[i] === '<' && /[!/A-Za-z?]/.test(line[i + 1] ?? '')) {
        const tagMatch = /^<\/?[A-Za-z0-9:._!-]+/.exec(line.slice(i))
        if (tagMatch) {
          pushToken(tokens, 'keyword', tagMatch[0])
          i += tagMatch[0].length
          while (i < line.length && line[i] !== '>') {
            const ch = line[i]!
            if (ch === '"' || ch === "'") {
              let j = i + 1
              while (j < line.length && line[j] !== ch) j++
              pushToken(tokens, 'string', line.slice(i, Math.min(line.length, j + 1)))
              i = Math.min(line.length, j + 1)
              continue
            }
            const attrMatch = /^[A-Za-z_:][A-Za-z0-9_.:-]*/.exec(line.slice(i))
            if (attrMatch) {
              pushToken(tokens, 'type', attrMatch[0])
              i += attrMatch[0].length
              continue
            }
            pushToken(tokens, 'plain', ch)
            i++
          }
          if (i < line.length && line[i] === '>') {
            pushToken(tokens, 'keyword', '>')
            i++
          }
          continue
        }
      }
      pushToken(tokens, 'plain', line[i]!)
      i++
    }
    return tokens
  }

  if (lang === 'yaml' || lang === 'toml') {
    let i = 0
    if (lang === 'toml' && /^\s*\[+[^\]#]+\]+/.test(line)) {
      const m = /^(\s*\[+[^\]#]+\]+)(.*)$/.exec(line)
      if (m) {
        pushToken(tokens, 'type', m[1]!)
        const rest = m[2]!
        if (rest.trim().startsWith('#')) pushToken(tokens, 'comment', rest)
        else pushToken(tokens, 'plain', rest)
        return tokens
      }
    }
    const keyMatch =
      lang === 'yaml'
        ? /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')(\s*:)/.exec(line)
        : /^(\s*)([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')(\s*=)/.exec(line)
    if (keyMatch) {
      pushToken(tokens, 'plain', keyMatch[1]!)
      pushToken(tokens, 'function', keyMatch[2]!)
      pushToken(tokens, 'plain', keyMatch[3]!)
      i = keyMatch[0].length
    }
    while (i < line.length) {
      const ch = line[i]!
      if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
        pushToken(tokens, 'comment', line.slice(i))
        break
      }
      if (ch === '"' || ch === "'") {
        let j = i + 1
        while (j < line.length) {
          if (line[j] === '\\' && ch === '"') {
            j += 2
            continue
          }
          if (line[j] === ch) {
            j++
            break
          }
          j++
        }
        pushToken(tokens, 'string', line.slice(i, j))
        i = j
        continue
      }
      const wordMatch = /^(?:true|false|null|yes|no)\b/i.exec(line.slice(i))
      if (wordMatch && (i === 0 || !/[A-Za-z0-9_-]/.test(line[i - 1]!))) {
        pushToken(tokens, 'number', wordMatch[0])
        i += wordMatch[0].length
        continue
      }
      const numMatch = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/i.exec(line.slice(i))
      if (numMatch && (i === 0 || /[\s:=\[,]/.test(line[i - 1]!))) {
        pushToken(tokens, 'number', numMatch[0])
        i += numMatch[0].length
        continue
      }
      pushToken(tokens, 'plain', ch)
      i++
    }
    return tokens
  }

  // General lexical scanner for TS/JS, JSON, Python, Go, Rust, Shell, CSS, SQL, C-family
  let i = 0
  while (i < line.length) {
    // Active C-style block comment /* ... */
    if (state.blockComment) {
      const closeIdx = line.indexOf('*/', i)
      if (closeIdx === -1) {
        pushToken(tokens, 'comment', line.slice(i))
        return tokens
      }
      pushToken(tokens, 'comment', line.slice(i, closeIdx + 2))
      state.blockComment = false
      i = closeIdx + 2
      continue
    }

    // Active Python triple-quoted string """...""" or '''...'''
    if (state.tripleQuote) {
      const q = state.tripleQuote
      const closeIdx = line.indexOf(q, i)
      if (closeIdx === -1) {
        pushToken(tokens, 'string', line.slice(i))
        return tokens
      }
      pushToken(tokens, 'string', line.slice(i, closeIdx + 3))
      state.tripleQuote = null
      i = closeIdx + 3
      continue
    }

    // Active JS/Go backtick multi-line string
    if (state.templateString) {
      let j = i
      let closed = false
      while (j < line.length) {
        if (line[j] === '\\' && lang === 'ts') {
          j += 2
          continue
        }
        if (line[j] === '`') {
          j++
          closed = true
          break
        }
        j++
      }
      pushToken(tokens, 'string', line.slice(i, j))
      if (closed) state.templateString = false
      i = j
      continue
    }

    const ch = line[i]!
    const next = line[i + 1] ?? ''

    // Comments
    if (
      (lang === 'ts' || lang === 'go' || lang === 'rust' || lang === 'c') &&
      ch === '/' &&
      next === '/'
    ) {
      pushToken(tokens, 'comment', line.slice(i))
      break
    }
    if (
      (lang === 'ts' || lang === 'go' || lang === 'rust' || lang === 'c' || lang === 'css' || lang === 'sql') &&
      ch === '/' &&
      next === '*'
    ) {
      state.blockComment = true
      continue
    }
    if ((lang === 'python' || lang === 'shell') && ch === '#') {
      pushToken(tokens, 'comment', line.slice(i))
      break
    }
    if (lang === 'sql' && ch === '-' && next === '-') {
      pushToken(tokens, 'comment', line.slice(i))
      break
    }

    // Python triple quotes
    if (lang === 'python' && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
      const q = line.slice(i, i + 3) as '"""' | "'''"
      const closeIdx = line.indexOf(q, i + 3)
      if (closeIdx === -1) {
        pushToken(tokens, 'string', line.slice(i))
        state.tripleQuote = q
        return tokens
      }
      pushToken(tokens, 'string', line.slice(i, closeIdx + 3))
      i = closeIdx + 3
      continue
    }

    // Backtick template/raw strings in TS/JS and Go
    if ((lang === 'ts' || lang === 'go') && ch === '`') {
      let j = i + 1
      let closed = false
      while (j < line.length) {
        if (line[j] === '\\' && lang === 'ts') {
          j += 2
          continue
        }
        if (line[j] === '`') {
          j++
          closed = true
          break
        }
        j++
      }
      pushToken(tokens, 'string', line.slice(i, j))
      if (!closed) state.templateString = true
      i = j
      continue
    }

    // Single / Double quoted strings (watch Rust lifetimes 'a!)
    if (ch === '"' || ch === "'") {
      if (lang === 'rust' && ch === "'") {
        const lifetime = /^'[A-Za-z_][A-Za-z0-9_]*(?!')/.exec(line.slice(i))
        if (lifetime) {
          pushToken(tokens, 'type', lifetime[0])
          i += lifetime[0].length
          continue
        }
      }
      let j = i + 1
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2
          continue
        }
        if (line[j] === ch) {
          j++
          break
        }
        j++
      }
      const literal = line.slice(i, j)
      if (lang === 'json' && ch === '"') {
        let k = j
        while (k < line.length && /\s/.test(line[k]!)) k++
        pushToken(tokens, line[k] === ':' ? 'function' : 'string', literal)
      } else {
        pushToken(tokens, 'string', literal)
      }
      i = j
      continue
    }

    // Decorators / CSS at-rules / Shell variables / CSS custom props
    if ((lang === 'ts' || lang === 'python' || lang === 'c') && ch === '@' && isIdentStart(next)) {
      let j = i + 1
      while (j < line.length && /[A-Za-z0-9_.]/.test(line[j]!)) j++
      pushToken(tokens, 'type', line.slice(i, j))
      i = j
      continue
    }
    if (lang === 'css' && ch === '@' && /[A-Za-z-]/.test(next)) {
      let j = i + 1
      while (j < line.length && /[A-Za-z0-9_-]/.test(line[j]!)) j++
      pushToken(tokens, 'keyword', line.slice(i, j))
      i = j
      continue
    }
    if (lang === 'css' && ch === '-' && next === '-' && /[A-Za-z]/.test(line[i + 2] ?? '')) {
      let j = i + 2
      while (j < line.length && /[A-Za-z0-9_-]/.test(line[j]!)) j++
      pushToken(tokens, 'type', line.slice(i, j))
      i = j
      continue
    }
    if (lang === 'shell' && ch === '$') {
      const varMatch = /^\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?$!*])/.exec(line.slice(i))
      if (varMatch) {
        pushToken(tokens, 'type', varMatch[0])
        i += varMatch[0].length
        continue
      }
    }
    if (lang === 'rust' && ch === '#' && (next === '[' || (next === '!' && line[i + 2] === '['))) {
      const closeB = line.indexOf(']', i + 2)
      if (closeB !== -1) {
        pushToken(tokens, 'type', line.slice(i, closeB + 1))
        i = closeB + 1
        continue
      }
    }

    // Numbers (and CSS hex colors / units)
    if (lang === 'css' && ch === '#' && /^[0-9a-fA-F]{3,8}\b/.test(line.slice(i + 1))) {
      const hexMatch = /^#[0-9a-fA-F]{3,8}\b/.exec(line.slice(i))!
      pushToken(tokens, 'number', hexMatch[0])
      i += hexMatch[0].length
      continue
    }
    if (/[0-9]/.test(ch) && (i === 0 || !isIdentPart(line[i - 1]!))) {
      const numMatch =
        /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?[\d_]+)?(?:n|[A-Za-z%]{1,4})?)/.exec(
          line.slice(i)
        )
      if (numMatch) {
        pushToken(tokens, 'number', numMatch[0])
        i += numMatch[0].length
        continue
      }
    }

    // Identifiers & Keywords
    if (isIdentStart(ch)) {
      let j = i + 1
      while (
        j < line.length &&
        (isIdentPart(line[j]!) || ((lang === 'css' || lang === 'shell') && line[j] === '-'))
      ) {
        j++
      }
      const word = line.slice(i, j)
      let after = j
      while (after < line.length && line[after] === ' ') after++
      const followedByParen = line[after] === '('

      let kind: SyntaxTokenKind = 'plain'
      if (lang === 'ts') {
        if (TS_KEYWORDS.has(word)) kind = 'keyword'
        else if (TS_LITERALS.has(word)) kind = 'number'
        else if (TS_BUILTIN_TYPES.has(word) || /^[A-Z][A-Za-z0-9_$]*$/.test(word)) kind = 'type'
        else if (followedByParen) kind = 'function'
      } else if (lang === 'json') {
        if (word === 'true' || word === 'false' || word === 'null') kind = 'number'
      } else if (lang === 'python') {
        if (PY_KEYWORDS.has(word)) kind = 'keyword'
        else if (PY_LITERALS.has(word)) kind = 'number'
        else if (followedByParen) kind = /^[A-Z]/.test(word) ? 'type' : 'function'
      } else if (lang === 'go') {
        if (GO_KEYWORDS.has(word)) kind = 'keyword'
        else if (GO_LITERALS.has(word)) kind = 'number'
        else if (GO_TYPES.has(word) || /^[A-Z]/.test(word)) kind = followedByParen ? 'function' : 'type'
        else if (followedByParen) kind = 'function'
      } else if (lang === 'rust') {
        if (RUST_KEYWORDS.has(word)) kind = 'keyword'
        else if (RUST_LITERALS.has(word)) kind = 'number'
        else if (RUST_TYPES.has(word) || /^[A-Z]/.test(word)) kind = 'type'
        else if (line[j] === '!' || followedByParen) kind = 'function'
      } else if (lang === 'c') {
        if (C_KEYWORDS.has(word)) kind = 'keyword'
        else if (C_LITERALS.has(word)) kind = 'number'
        else if (C_TYPES.has(word) || /^[A-Z]/.test(word)) kind = 'type'
        else if (followedByParen) kind = 'function'
      } else if (lang === 'shell') {
        if (SHELL_KEYWORDS.has(word)) kind = 'keyword'
      } else if (lang === 'sql') {
        const upper = word.toUpperCase()
        if (SQL_KEYWORDS.has(upper)) kind = 'keyword'
        else if (upper === 'TRUE' || upper === 'FALSE') kind = 'number'
        else if (followedByParen) kind = 'function'
      } else if (lang === 'css') {
        if (line[after] === ':') kind = 'function'
        else if (followedByParen) kind = 'function'
      }

      pushToken(tokens, kind, word)
      i = j
      continue
    }

    pushToken(tokens, 'plain', ch)
    i++
  }

  return tokens
}

function classifyDiffLine(line: string): DiffLineKind {
  if (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ')
  ) {
    return 'meta'
  }
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'del'
  return 'normal'
}

export function highlightCodeLines(content: string, language: SyntaxLanguage): readonly HighlightedCodeLine[] {
  const normalized = content.replace(/\r\n?/g, '\n')
  const rawLines = normalized.split('\n')
  const skipLexical = normalized.length > MAX_TOKENIZE_CHARS
  const state: ScanState = {
    blockComment: false,
    tripleQuote: null,
    templateString: false,
    xmlComment: false
  }

  return rawLines.map((line, idx) => {
    const lineNumber = idx + 1
    if (language === 'diff') {
      const diffKind = classifyDiffLine(line)
      return {
        lineNumber,
        diffKind,
        tokens: line ? [{ kind: 'plain', text: line }] : []
      }
    }
    return {
      lineNumber,
      diffKind: 'normal',
      tokens: skipLexical
        ? line
          ? [{ kind: 'plain', text: line }]
          : []
        : tokenizeCodeLine(line, language, state)
    }
  })
}
