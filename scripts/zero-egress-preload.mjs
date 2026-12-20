import dns from 'node:dns'
import { appendFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import tls from 'node:tls'

const logPath = process.env.HARBOR_ZERO_EGRESS_LOG?.trim() || ''
const shouldBlock = process.env.HARBOR_ZERO_EGRESS_BLOCK !== '0'
const active = Boolean(logPath || process.env.HARBOR_ZERO_EGRESS_ENABLE === '1')

const LOOPBACK_IPV4_RE = /^127(?:\.\d{1,3}){3}$/
const LOOPBACK_MAPPED_IPV6_RE = /^::ffff:127(?:\.\d{1,3}){3}$/i

function isLoopbackHost(rawHost) {
  if (rawHost === undefined || rawHost === null) return true
  const trimmed = String(rawHost).trim().toLowerCase()
  if (!trimmed) return true
  const unbracketed =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  if (unbracketed === 'localhost' || unbracketed === '::1') return true
  if (LOOPBACK_IPV4_RE.test(unbracketed)) return true
  if (LOOPBACK_MAPPED_IPV6_RE.test(unbracketed)) return true
  return false
}

function recordViolation(kind, host, port, target) {
  const entry = {
    runtime: 'node',
    pid: process.pid,
    ppid: process.ppid,
    kind,
    host: host ?? '',
    port: port ?? '',
    target: target ?? '',
    ts: Date.now()
  }
  if (logPath) {
    try {
      appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch {
      // Best-effort recording
    }
  }
  return entry
}

function egressError(kind, detail) {
  const err = new Error(`EGRESS_BLOCKED: Non-loopback ${kind} blocked (${detail})`)
  err.code = 'EGRESS_BLOCKED'
  return err
}

function parseNetConnectTarget(args) {
  if (!args || args.length === 0) return { isUnix: false, host: undefined, port: undefined }
  const first = args[0]
  if (Array.isArray(first)) {
    return parseNetConnectTarget(first)
  }
  if (typeof first === 'string') {
    if (/^\d+$/.test(first)) {
      const host = typeof args[1] === 'string' ? args[1] : undefined
      return { isUnix: false, host, port: Number(first) }
    }
    return { isUnix: true, host: undefined, port: undefined }
  }
  if (typeof first === 'number') {
    const host = typeof args[1] === 'string' ? args[1] : undefined
    return { isUnix: false, host, port: first }
  }
  if (first && typeof first === 'object') {
    if (typeof first.path === 'string' && first.path.length > 0) {
      return { isUnix: true, host: undefined, port: undefined }
    }
    return {
      isUnix: false,
      host: first.host ?? first.hostname,
      port: first.port
    }
  }
  return { isUnix: false, host: undefined, port: undefined }
}

function extractHttpTarget(input, options) {
  if (input instanceof URL) {
    return { host: input.hostname, port: input.port, target: input.href, isUnix: false }
  }
  if (typeof input === 'string') {
    try {
      const parsed = new URL(input)
      return { host: parsed.hostname, port: parsed.port, target: parsed.href, isUnix: false }
    } catch {
      return { host: input, port: '', target: input, isUnix: false }
    }
  }
  const obj = input && typeof input === 'object' ? input : options
  if (obj && typeof obj === 'object') {
    if (typeof obj.socketPath === 'string' && obj.socketPath.length > 0) {
      return { isUnix: true, host: undefined, port: undefined, target: obj.socketPath }
    }
    const rawHost = obj.hostname ?? obj.host ?? 'localhost'
    const hostStr = String(rawHost).includes(':') && !String(rawHost).startsWith('[')
      ? String(rawHost).split(':')[0]
      : String(rawHost)
    return {
      isUnix: false,
      host: hostStr,
      port: obj.port ?? '',
      target: `${obj.protocol ?? 'http:'}//${hostStr}${obj.port ? `:${obj.port}` : ''}${obj.path ?? '/'}`
    }
  }
  return { isUnix: false, host: 'localhost', port: '', target: '' }
}

function installHooks() {
  if (!active || globalThis.__HARBOR_ZERO_EGRESS_HOOKED__) return
  globalThis.__HARBOR_ZERO_EGRESS_HOOKED__ = true

  // 1. net.Socket.prototype.connect, net.connect, net.createConnection
  const origSocketConnect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function patchedSocketConnect(...args) {
    const { isUnix, host, port } = parseNetConnectTarget(args)
    if (!isUnix && !isLoopbackHost(host)) {
      const target = `${host}:${port ?? ''}`
      recordViolation('net.socket.connect', host, port, target)
      if (shouldBlock) {
        const err = egressError('net.socket.connect', target)
        queueMicrotask(() => this.destroy(err))
        return this
      }
    }
    return origSocketConnect.apply(this, args)
  }

  const origNetConnect = net.connect
  const patchedNetConnect = function patchedNetConnect(...args) {
    const { isUnix, host, port } = parseNetConnectTarget(args)
    if (!isUnix && !isLoopbackHost(host)) {
      const target = `${host}:${port ?? ''}`
      recordViolation('net.connect', host, port, target)
      if (shouldBlock) {
        throw egressError('net.connect', target)
      }
    }
    return origNetConnect.apply(this, args)
  }
  net.connect = patchedNetConnect
  net.createConnection = patchedNetConnect

  // 2. tls.connect
  const origTlsConnect = tls.connect
  tls.connect = function patchedTlsConnect(...args) {
    const parsed = parseNetConnectTarget(args)
    const first = args[0]
    const servername =
      first && typeof first === 'object' && typeof first.servername === 'string'
        ? first.servername
        : undefined
    const host = parsed.host ?? servername
    if (!parsed.isUnix && !isLoopbackHost(host)) {
      const target = `${host}:${parsed.port ?? 443}`
      recordViolation('tls.connect', host, parsed.port ?? 443, target)
      if (shouldBlock) {
        throw egressError('tls.connect', target)
      }
    }
    return origTlsConnect.apply(this, args)
  }

  // 3. dns.lookup & dns.resolve* & dns.promises.*
  const origDnsLookup = dns.lookup
  dns.lookup = function patchedDnsLookup(hostname, ...rest) {
    if (!isLoopbackHost(hostname)) {
      recordViolation('dns.lookup', hostname, '', String(hostname))
      if (shouldBlock) {
        const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null
        const err = egressError('dns.lookup', String(hostname))
        if (cb) {
          queueMicrotask(() => cb(err))
          return
        }
        throw err
      }
    }
    return origDnsLookup.call(this, hostname, ...rest)
  }

  const resolveMethods = [
    'resolve',
    'resolve4',
    'resolve6',
    'resolveAny',
    'resolveCname',
    'resolveMx',
    'resolveNaptr',
    'resolveNs',
    'resolvePtr',
    'resolveSoa',
    'resolveSrv',
    'resolveTxt'
  ]
  for (const method of resolveMethods) {
    const orig = dns[method]
    if (typeof orig === 'function') {
      dns[method] = function patchedDnsResolve(hostname, ...rest) {
        if (!isLoopbackHost(hostname)) {
          recordViolation(`dns.${method}`, hostname, '', String(hostname))
          if (shouldBlock) {
            const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null
            const err = egressError(`dns.${method}`, String(hostname))
            if (cb) {
              queueMicrotask(() => cb(err))
              return
            }
            throw err
          }
        }
        return orig.call(this, hostname, ...rest)
      }
    }
    const origPromise = dns.promises?.[method]
    if (typeof origPromise === 'function') {
      dns.promises[method] = async function patchedDnsPromiseResolve(hostname, ...rest) {
        if (!isLoopbackHost(hostname)) {
          recordViolation(`dns.promises.${method}`, hostname, '', String(hostname))
          if (shouldBlock) {
            throw egressError(`dns.promises.${method}`, String(hostname))
          }
        }
        return origPromise.call(this, hostname, ...rest)
      }
    }
  }

  if (typeof dns.promises?.lookup === 'function') {
    const origPromiseLookup = dns.promises.lookup
    dns.promises.lookup = async function patchedDnsPromiseLookup(hostname, ...rest) {
      if (!isLoopbackHost(hostname)) {
        recordViolation('dns.promises.lookup', hostname, '', String(hostname))
        if (shouldBlock) {
          throw egressError('dns.promises.lookup', String(hostname))
        }
      }
      return origPromiseLookup.call(this, hostname, ...rest)
    }
  }

  // 4. http.request / http.get / https.request / https.get
  for (const [modName, mod] of [
    ['http', http],
    ['https', https]
  ]) {
    for (const fnName of ['request', 'get']) {
      const orig = mod[fnName]
      if (typeof orig !== 'function') continue
      mod[fnName] = function patchedHttpCall(input, options, cb) {
        const parsed = extractHttpTarget(input, typeof options === 'object' ? options : undefined)
        if (!parsed.isUnix && !isLoopbackHost(parsed.host)) {
          recordViolation(`${modName}.${fnName}`, parsed.host, parsed.port, parsed.target)
          if (shouldBlock) {
            throw egressError(`${modName}.${fnName}`, parsed.target || String(parsed.host))
          }
        }
        return orig.call(this, input, options, cb)
      }
    }
  }

  // 5. globalThis.fetch
  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch
    globalThis.fetch = async function patchedFetch(input, init) {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : typeof input?.url === 'string'
              ? input.url
              : ''
      if (rawUrl) {
        try {
          const parsed = new URL(rawUrl)
          if (!isLoopbackHost(parsed.hostname)) {
            recordViolation('fetch', parsed.hostname, parsed.port, parsed.href)
            if (shouldBlock) {
              throw egressError('fetch', parsed.href)
            }
          }
        } catch (err) {
          if (err && err.code === 'EGRESS_BLOCKED') throw err
        }
      }
      return origFetch.call(this, input, init)
    }
  }

  // 6. globalThis.WebSocket
  if (typeof globalThis.WebSocket === 'function') {
    const OrigWebSocket = globalThis.WebSocket
    class GuardedWebSocket extends OrigWebSocket {
      constructor(url, protocols) {
        const rawUrl = url instanceof URL ? url.href : String(url)
        let parsed = null
        try {
          parsed = new URL(rawUrl)
        } catch {
          parsed = null
        }
        if (parsed && !isLoopbackHost(parsed.hostname)) {
          recordViolation('WebSocket', parsed.hostname, parsed.port, parsed.href)
          if (shouldBlock) {
            throw egressError('WebSocket', parsed.href)
          }
        }
        super(url, protocols)
      }
    }
    globalThis.WebSocket = GuardedWebSocket
  }

  try {
    syncBuiltinESMExports()
  } catch {
    // Ignore if unavailable in older runtimes
  }
}

installHooks()
