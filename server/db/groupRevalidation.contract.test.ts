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

// The inventory of project mutations and why each is (or is not) revalidated. A new one must be added here.
test('inventory: every project mutation is either revalidated or has a stated reason', () => {
  const src = read('./projects.ts')
  const exported = [...src.matchAll(/export async function (\w+)\(/g)].map((m) => m[1]!)
  const revalidated = ['updateProject', 'deleteProject', 'addMember', 'updateMemberRole', 'removeMember', 'addFiles', 'deleteFile', 'attachSession', 'detachSession', 'historyRewriteAccess']
  const readOnlyOrCacheOk: Record<string, string> = {
    getProjectRole: 'read',
    listProjects: 'read',
    getProject: 'read (withRole read)',
    listMembers: 'read',
    listFiles: 'read',
    getFile: 'read',
    fileSlots: 'read-only slot count (withRole manageFiles revalidates anyway)',
    listProjectSessions: 'read',
    getProjectTurnContext: 'read/post: bounded by the 60 s group cache window (D20 ruling, documented in SECURITY.md)',
    // creating a project makes the caller its OWNER row; the caller's SCIM groups play no part in the decision
    createProject: 'group-independent: the creator becomes owner; no group membership is read or granted',
  }
  for (const n of revalidated) assert.ok(exported.includes(n), `${n} is exported`)
  for (const n of Object.keys(readOnlyOrCacheOk)) assert.ok(exported.includes(n), `${n} is exported`)
  const unlisted = exported.filter((n) => !revalidated.includes(n) && !(n in readOnlyOrCacheOk) && n !== 'revalidateGroups')
  assert.deepEqual(unlisted, [], 'every exported project function must be listed as revalidated or given a reason')
})
