// S-01 (D19 = B): "admin route" is defined in ONE place, requireAdmin. The binding marks a read it let through
// while the identity is unverified; requireAdmin refuses such a request with 503. This test fails if an admin
// route is registered without requireAdmin, so a new admin route is covered automatically or the build breaks.
//
//   node --test server/identityBinding.adminCoverage.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { requireAdmin } from './middleware/requireAdmin.ts'

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (name === 'node_modules') continue
    if (statSync(p).isDirectory()) sources(p, out)
    else if (p.endsWith('.ts') && !/\.test\.|\.qa|\.review|\.red\./.test(p)) out.push(p)
  }
  return out
}

test('every /api/admin and /api/admins route registration goes through requireAdmin', () => {
  const re = /\b(?:app|router)\.(?:get|post|put|patch|delete|all|use)\(\s*(['"`])(\/api\/admins?(?:[/'"`:?]|$)[^'"`]*|\/api\/admins?)\1([^\n]*)/g
  const seen: string[] = []
  const missing: string[] = []
  for (const file of sources('server')) {
    const text = readFileSync(file, 'utf8')
    for (const m of text.matchAll(re)) {
      seen.push(`${file}: ${m[2]}`)
      // the middleware chain is on the registration line (`auth, requireAdmin, handler`)
      if (!/requireAdmin/.test(m[3])) missing.push(`${file}: ${m[2]}`)
    }
  }
  assert.ok(seen.length > 20, `found only ${seen.length} admin registrations: the scan is broken`)
  assert.deepEqual(missing, [], 'admin routes without requireAdmin fail open during a SCIM outage')
})

test('requireAdmin refuses a request marked identityUnverified with 503 identity_unverified before any lookup', async () => {
  const sent: { status?: number; body?: unknown; headers: Record<string, string> } = { headers: {} }
  const res = {
    status(c: number) { sent.status = c; return this },
    setHeader(k: string, v: string) { sent.headers[k.toLowerCase()] = v; return this },
    json(b: unknown) { sent.body = b; return this },
  }
  let nexted = false
  await requireAdmin({ method: 'GET', email: 'a@example.com', token: 't', identityUnverified: true } as never, res as never, (() => { nexted = true }) as never)
  assert.equal(nexted, false)
  assert.equal(sent.status, 503)
  assert.equal((sent.body as { code: string }).code, 'identity_unverified')
  assert.ok(Number(sent.headers['retry-after']) > 0)
})
