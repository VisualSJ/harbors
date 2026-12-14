import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function fingerprint(cert: X509Certificate) {
  return cert.fingerprint256.replaceAll(':', '').toLowerCase()
}

export function identity(dir: string) {
  const path = join(dir, 'identity.pem')
  if (!existsSync(path)) {
    // Capture both PEM blocks without putting the private key on the command line.
    const pem = execFileSync(
      'openssl',
      [
        'req',
        '-new',
        '-x509',
        '-nodes',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-days',
        '3650',
        '-subj',
        '/CN=Harbors Node',
        '-keyout',
        '-',
        '-out',
        '-'
      ],
      { timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }
    )
    new X509Certificate(pem)
    writeFileSync(path + '.tmp', pem, { mode: 0o600 })
    renameSync(path + '.tmp', path)
  }
  const pem = readFileSync(path)
  return { key: pem, cert: pem, nodeId: fingerprint(new X509Certificate(pem)) }
}
