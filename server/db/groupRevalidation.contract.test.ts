// C-10 (QA r1): every project/share mutation revalidates the caller's SCIM groups
// instead of trusting the 60 s cache. A source contract: the first statement of each
// listed function drops the cached groups. Add a new mutation here when you add one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read = (f: string) => fs.readFileSync(new URL(f, import.meta.url), 'utf8')
function body(src: string, name: string): string {
  const i = src.indexOf(`export async function ${name}(`)
  assert.ok(i >= 0, `${name} not found`)
  const next = src.indexOf('\nexport ', i + 10)
  return src.slice(i, next < 0 ? undefined : next)
}

test('share mutations drop the cached groups first', () => {
  const src = read('./shares.ts')
  for (const n of ['authorizeCreate', 'createShare', 'setExpiry', 'revokeShare', 'addRecipient', 'setRecipientRole', 'removeRecipient', 'checkRecipientWrite', 'forkShare']) {
    assert.match(body(src, n), /projectGroups\.invalidate\(/, `${n} must revalidate groups`)
  }
})

test('project mutations: withRole revalidates everything but read/post; removeMember and historyRewriteAccess call revalidateGroups', () => {
  const src = read('./projects.ts')
  assert.match(src, /CACHE_OK_ACTIONS = new Set\(\['read', 'post'\]\)/, 'attachSession must not be cache-safe')
  assert.match(src, /if \(!CACHE_OK_ACTIONS\.has\(action\)\) revalidateGroups\(userEmail\)/)
  for (const n of ['removeMember', 'historyRewriteAccess']) assert.match(body(src, n), /revalidateGroups\(userEmail\)/, n)
})
