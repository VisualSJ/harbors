// Keep the existing debt visible. Never exempt a new advisory or a different package version.
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

const known = new Set([
  'happy-dom@20.8.3 GHSA-w4gp-fjgq-3q4g',
  'happy-dom@20.8.3 GHSA-6q6h-j7hj-3r64',
  'happy-dom@20.8.3 GHSA-834v-8h66-3h79',
  'happy-dom@20.8.3 GHSA-c8p4-j97h-3vg8',
  'tinypool@1.1.1 GHSA-5gmw-xhrv-c9v3',
  'tinypool@1.1.1 GHSA-85c8-ppgw-ccpr',
  'zod@3.25.76 GHSA-mrhx-c7xc-m3w5',
  'ws@8.23.2 GHSA-8862-65x6-997w',
  'ws@8.23.2 GHSA-25qv-j4h4-x525'
])

const result = spawnSync('pnpm', ['audit', '--json'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
if (result.error || ![0, 1].includes(result.status)) throw result.error ?? Error('pnpm audit failed')
const { advisories, metadata } = JSON.parse(result.stdout)
if (!metadata?.vulnerabilities || !advisories) throw Error('Invalid pnpm audit report')
const rows = []
for (const advisory of Object.values(advisories)) {
  if (!['high', 'critical'].includes(advisory.severity)) continue
  if (!advisory.findings?.length) throw Error('Missing audit findings')
  for (const { version } of advisory.findings) {
    const key = `${advisory.module_name}@${version} ${advisory.github_advisory_id}`
    const baseline = known.has(key)
    rows.push(`- ${baseline ? 'Existing' : 'NEW'} · ${advisory.severity} · ${key}`)
    if (!baseline) process.exitCode = 1
  }
}
const summary = ['### Dependency audit', ...rows, ''].join('\n')
console.log(summary)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
