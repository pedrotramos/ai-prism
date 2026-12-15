// Guard: no real-looking e-mail address in tracked files (synthetic data only).
//   node --test tests/privacyEmails.test.mjs
// Reserved domains (RFC 2606 / 6761) are always fine. Anything else must be in
// ALLOWED_DOMAINS below, each with the reason it is not a person's address.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Build output and third-party metadata carry upstream package authors.
const SKIP_PATH = /^(client\/dist\/|server-dist\/|package-lock\.json$)/

const ALLOWED_DOMAINS = new Map([
  // URL-userinfo / SSRF / egress-policy fixtures: the "address" is a URL authority, not a mailbox.
  ['good.com', 'urlEgressPolicy userinfo fixture'],
  ['cdn.good.com', 'urlEgressPolicy userinfo fixture'],
  ['evil.com', 'urlEgressPolicy userinfo fixture'],
  ['x.evil.com', 'egressLog userinfo fixture'],
  ['attacker.io', 'genieExport userinfo-host fixture'],
  // Identity-binding fixtures that model a foreign tenant (SCIM / Entra shapes).
  ['partner.com', 'identityBinding external-user fixture'],
  ['tenant.onmicrosoft.com', 'identityBinding Entra UPN fixture'],
  // Microsoft Graph docs use the vendor's own placeholder tenant.
  ['contoso.com', 'Microsoft docs placeholder tenant'],
  // Negative fixtures proving the publish guard rejects non-reserved domains.
  ['acme.com', 'fixtureServer publish-guard negative case'],
  // Input-validation fixture (over-long local part).
  ['t.io', 'adminObservability oversized-address case'],
])

const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g

export function isReserved(domain) {
  const d = domain.toLowerCase()
  return /(^|\.)example\.(com|org|net)$/.test(d) || /\.(test|invalid|example|localhost)$/.test(d)
}

export function offenders(text) {
  const out = []
  for (const m of text.matchAll(EMAIL_RE)) {
    const domain = m[1].toLowerCase()
    if (!isReserved(domain) && !ALLOWED_DOMAINS.has(domain)) out.push(domain)
  }
  return out
}

test('the matcher flags real domains and passes reserved ones', () => {
  assert.deepEqual(offenders('a@example.com b@x.test c@y.invalid d@mail.example'), [])
  // Built at runtime so this file does not itself contain a real-looking address.
  const real = ['gmail', 'com'].join('.')
  const corp = ['corp', 'databricks', 'com'].join('.')
  assert.deepEqual(offenders(`a@${real} b@${corp}`), [real, corp])
})

test('no tracked file contains an e-mail on a non-reserved domain', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 })
    .split('\0')
    .filter((f) => f && !SKIP_PATH.test(f))
  const bad = []
  for (const f of files) {
    let buf
    try {
      buf = readFileSync(path.join(ROOT, f))
    } catch {
      continue // deleted in the working tree
    }
    if (buf.includes(0)) continue // binary
    const hits = offenders(buf.toString('utf8'))
    if (hits.length) bad.push(`${f}: ${[...new Set(hits)].map((d) => `<user>@${d}`).join(', ')}`)
  }
  assert.deepEqual(bad, [], `real-looking e-mail domains (use <user>@example.com, or allowlist with a reason):\n${bad.join('\n')}`)
})
