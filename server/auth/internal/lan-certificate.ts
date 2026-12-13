import { execFile } from 'node:child_process'
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto'
import { chmod, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ensurePrivateDir } from './auth.js'

const run = promisify(execFile)
export interface LanCertificate {
  readonly cert: string
  readonly key: string
  readonly fingerprint: string
  readonly certificatePath?: string
}

async function load(host: string, certPath: string, keyPath: string, certificatePath?: string): Promise<LanCertificate> {
  const [key, cert] = await Promise.all([readFile(keyPath, 'utf8'), readFile(certPath, 'utf8')])
  const leaf = new X509Certificate(cert)
  const root = certificatePath ? new X509Certificate(await readFile(certificatePath)) : leaf
  if (!leaf.checkIP(host) || !leaf.checkPrivateKey(createPrivateKey(key)) ||
      Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now() ||
      (certificatePath && (!root.ca || !leaf.verify(root.publicKey)))) {
    throw new Error('LAN certificate is expired, invalid or does not match the selected IP')
  }
  return { key, cert, certificatePath, fingerprint: root.fingerprint256 }
}

// Generate an IP-specific chain in a new private directory. Never publish a root
// while its signing key exists. No trust-store changes, downloads or global CA.
export async function prepareLanCertificate(dir: string, host: string): Promise<LanCertificate> {
  if (!isIPv4(host)) throw new Error('Select an IPv4 address')
  const { HARBOR_LAN_CERT: cert, HARBOR_LAN_KEY: key } = process.env
  if (cert || key) {
    if (!cert || !key) throw new Error('Set both HARBOR_LAN_CERT and HARBOR_LAN_KEY')
    return load(host, cert, key)
  }
  const prepared = await ensurePrivateDir(dir)
  if (!prepared.ok) throw new Error(prepared.error.message)
  const target = join(dir, host)
  const read = () => load(host, join(target, 'server.pem'), join(target, 'server.key'), join(target, 'Harbors.crt'))
  try {
    return await read()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const temp = await mkdtemp(join(dir, '.issue-'))
  const openssl = (...args: string[]) => run('openssl', args, { cwd: temp, timeout: 12_000 })
  try {
    const name = 'Harbors ' + host + ' ' + randomBytes(4).toString('hex')
    await writeFile(join(temp, 'extensions.cnf'), [
      '[req]', 'prompt=no', 'distinguished_name=dn', '[dn]', 'CN=' + name,
      '[root]', 'basicConstraints=critical,CA:TRUE,pathlen:0', 'keyUsage=critical,keyCertSign,cRLSign',
      'subjectKeyIdentifier=hash', '[leaf]', 'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment', 'extendedKeyUsage=serverAuth',
      'authorityKeyIdentifier=keyid', 'subjectAltName=IP:' + host
    ].join('\n'))
    const req = ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-config', 'extensions.cnf']
    await openssl(...req, '-x509', '-extensions', 'root', '-days', '366', '-keyout', 'issuer.key', '-out', 'Harbors.crt')
    await openssl(...req, '-subj', '/CN=' + host, '-keyout', 'server.key', '-out', 'server.csr')
    await openssl('x509', '-req', '-in', 'server.csr', '-CA', 'Harbors.crt', '-CAkey', 'issuer.key',
      '-set_serial', '0x' + randomBytes(16).toString('hex'), '-days', '365', '-sha256',
      '-extfile', 'extensions.cnf', '-extensions', 'leaf', '-out', 'server.pem')
    for (const file of ['issuer.key', 'extensions.cnf', 'server.csr']) await unlink(join(temp, file))
    await chmod(join(temp, 'server.key'), 0o600)
    await rename(temp, target)
  } catch {
    await rm(temp, { recursive: true, force: true })
    throw new Error('Could not issue LAN certificate. Check OpenSSL or supply HARBOR_LAN_CERT and HARBOR_LAN_KEY.')
  }
  return read()
}
