// D6 guard (T8): the Observability Center reads metadata only, so the deck's `meta.review.findings` (the user's own text) must never be selected or returned there.
// A static guard over the admin read paths: the routes, the db module, the audit table and the SQL functions of 0047/0046.
//   node --test server/observabilityNoFindings.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const code = (s: string) => s.replace(/^\s*(--|\/\/).*$/gm, '')

test('the observability routes and db module never touch a deck, its meta, its review or its findings', () => {
  for (const f of ['./routes/adminObservability.ts', './db/observability.ts', './db/adminShares.ts', './domains/artifacts/routes/adminShares.ts']) {
    const src = code(read(f))
    assert.doesNotMatch(src, /chat_decks|\bfindings\b|meta\.review|\.review\b/, f)
  }
})

test('the aip_admin_* SQL functions never read a content or meta column or a deck table', () => {
  for (const f of ['../server/migrations/0047_observability.up.sql', '../server/migrations/0046_admin_read_hardening.up.sql']) {
    const sql = code(read(f.replace('../server/', './')))
    assert.doesNotMatch(sql, /chat_decks|\bfindings\b|\.content\b|\.meta\b|\bv\.content\b/i, f)
  }
})
