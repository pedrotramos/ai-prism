// Guard: no real-looking e-mail address in tracked files (synthetic data only).
//   node --test tests/privacyEmails.test.mjs
// Reserved domains (RFC 2606 / 6761) are always fine. Anything else must be in
// ALLOWED_DOMAINS below, each with the reason it is not a person's address.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// The hashed client build and the lockfile carry upstream package authors, so they skip the
// general domain check. They are still scanned for the employer domain (EMPLOYER_RE below).
// server-dist/appkit*.mjs is what `npm start` runs, so it gets the full check.
const SKIP_PATH = /^(client\/dist\/|package-lock\.json$)/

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
  // Upstream author in a bundled third-party licence header inside server-dist/appkit*.mjs (required attribution).
  ['spam.raszi.hu', 'bundled third-party licence attribution in server-dist/appkit*.mjs'],
  // Bundled dotenv (a dependency of the AppKit bundle) shows a vault URI (`dotenv://:key_…@dotenvx.com/…`) in an error message: userinfo, not a mailbox.
  ['dotenvx.com', 'bundled third-party dotenv vault-URI example in server-dist/appkit*.mjs'],
  // Input-validation fixture (over-long local part).
  ['t.io', 'adminObservability oversized-address case'],
])

const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g

// Built at runtime so this file never contains the employer domain next to a local part.
const EMPLOYER = ['databricks', 'com'].join('.')
const EMPLOYER_RE = new RegExp(`[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)*${EMPLOYER.replaceAll('.', '\\.')}`, 'i')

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

// server-dist is build output (not tracked): this runs wherever the build ran (the CI build job runs it right after `npm run bundle`).
const BUNDLE_BUILT = existsSync(path.join(ROOT, 'server-dist/appkit.mjs'))
test('the built runtime bundle is scanned and carries no real fallback address', { skip: !BUNDLE_BUILT && 'server-dist not built (npm run bundle)' }, () => {
  const files = readdirSync(path.join(ROOT, 'server-dist')).filter((f) => /^(appkit|archive-worker).*\.mjs$/.test(f))
  assert.ok(files.includes('appkit.mjs'))
  // The chunks also hold compressed data blobs (fonts, geometry) whose bytes can spell an address-shaped string by chance: a match counts only when its
  // domain ends in a TLD a real address would use.
  const REAL_TLD = /\.(com|org|net|io|dev|co|ai|app|edu|gov|me|us|uk|de|fr|es|pt|br|hu)$/
  for (const f of files) {
    assert.deepEqual(offenders(readFileSync(path.join(ROOT, 'server-dist', f), 'utf8')).filter((d) => REAL_TLD.test(d)), [], f)
    assert.ok(!SKIP_PATH.test(`server-dist/${f}`), `server-dist/${f} must not be skipped by the guard`)
  }
})

/** entries: [{ path, buf }]. Returns redacted "<path>: <user>@<domain>" lines. */
export function scanFiles(entries) {
  const bad = []
  for (const { path: f, buf } of entries) {
    if (buf.includes(0)) continue // binary
    const text = buf.toString('utf8')
    if (SKIP_PATH.test(f)) {
      // skipped for the general check; the employer domain with ANY local part still fails
      if (EMPLOYER_RE.test(text)) bad.push(`${f}: <user>@${EMPLOYER}`)
      continue
    }
    const hits = offenders(text)
    if (hits.length) bad.push(`${f}: ${[...new Set(hits)].map((d) => `<user>@${d}`).join(', ')}`)
  }
  return bad
}

test('no tracked file contains an e-mail on a non-reserved domain', () => {
  const entries = []
  for (const f of execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 }).split('\0')) {
    if (!f) continue
    try {
      entries.push({ path: f, buf: readFileSync(path.join(ROOT, f)) })
    } catch {
      // deleted in the working tree
    }
  }
  const bad = scanFiles(entries)
  assert.deepEqual(bad, [], `real-looking e-mail domains (use <user>@example.com, or allowlist with a reason):\n${bad.join('\n')}`)
})

// Skipped paths (client/dist, package-lock.json) are still checked for the employer domain.
// The probe and the needle are built at runtime so this file holds no real-looking address.
test('a synthetic employer-domain probe in a client/dist path fails the guard', () => {
  const employer = ['databricks', 'com'].join('.')
  const probe = `${['probe', 'user'].join('.')}@${employer}`
  const bad = scanFiles([
    { path: 'client/dist/assets/index-probe.js', buf: Buffer.from(`var a="${probe}"`) },
    { path: 'package-lock.json', buf: Buffer.from(`"author": "${probe}"`) },
    { path: 'client/dist/assets/clean.js', buf: Buffer.from('var a="x@example.com"; var b="https://docs.' + employer + '/"') },
  ])
  assert.equal(bad.length, 2)
  assert.ok(bad[0].startsWith('client/dist/assets/index-probe.js: '))
  assert.ok(bad[1].startsWith('package-lock.json: '))
  assert.ok(bad.every((l) => !l.includes(probe)), 'the report must stay redacted')
})
