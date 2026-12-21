// Security C-03 (release 2.1.0): the org tool policy read fails CLOSED. A rejected or timed-out read never re-enables a group an admin disabled.
//
//   node --test server/toolPolicyGuard.test.ts
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readToolPolicy, failClosedPolicy, resetToolPolicyCache, FAIL_CLOSED_KEYS, POLICY_LKG_TTL_MS } from './toolPolicyGuard.ts'
import { buildToolDefs, TOOL_GROUP_KEYS } from './domains/chat/tools.ts'
import { applyToolPolicyNotice } from './domains/chat/turn.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
beforeEach(() => resetToolPolicyCache())

const warnings: unknown[][] = []
const base = { warn: (...a: unknown[]) => void warnings.push(a), now: () => 1000 }
const rejects = async () => {
  throw new Error('db down')
}
const hangs = () => new Promise<never>(() => {})

test('FAIL_CLOSED_KEYS covers every tool group the app toggles', () => {
  for (const k of TOOL_GROUP_KEYS) assert.ok(FAIL_CLOSED_KEYS.includes(k as never), k)
  assert.equal(failClosedPolicy().python, false)
})

test('a successful read is returned as is and not degraded', async () => {
  const r = await readToolPolicy('a@example.com', 't', { ...base, get: async () => ({ python: false }) })
  assert.deepEqual(r, { policy: { python: false }, degraded: false, source: 'db' })
})

test('a rejected read with no last-known-good fails closed, degraded, and logs once', async () => {
  warnings.length = 0
  const r = await readToolPolicy('a@example.com', 't', { ...base, get: rejects })
  assert.equal(r.degraded, true)
  assert.equal(r.source, 'fail-closed')
  for (const k of FAIL_CLOSED_KEYS) assert.equal(r.policy[k], false, k)
  assert.equal(warnings.length, 1)
})

test('a timed-out read fails closed too', async () => {
  const r = await readToolPolicy('a@example.com', 't', { ...base, get: hangs, timeoutMs: 20 })
  assert.equal(r.degraded, true)
  assert.equal(r.policy['web-search'], false)
})

test('within the TTL the last-known-good policy is used (disabled stays disabled), after it fails closed', async () => {
  let t = 1000
  const deps = { warn: () => {}, now: () => t }
  await readToolPolicy('a@example.com', 't', { ...deps, get: async () => ({ python: false, uc: true }) })
  t += POLICY_LKG_TTL_MS - 1
  const lkg = await readToolPolicy('a@example.com', 't', { ...deps, get: rejects })
  assert.equal(lkg.source, 'last-known-good')
  assert.equal(lkg.policy.python, false)
  assert.equal(lkg.degraded, false)
  t += 2
  const closed = await readToolPolicy('a@example.com', 't', { ...deps, get: rejects })
  assert.equal(closed.source, 'fail-closed')
})

test('disabled groups are neither offered nor invocable after a failed read', async () => {
  const { policy } = await readToolPolicy('a@example.com', 't', { ...base, get: rejects })
  const refs = [{ kind: 'genie-one' }, { kind: 'vector-search', indexName: 'i.s.x' }, { kind: 'mcp-external', connectionName: 'c' }]
  const built = await buildToolDefs(refs, 'tok', 'a@example.com', { includePython: true, includeImage: true, toolPolicy: policy, webSearch: { registered: true } })
  assert.equal(built.tools.length, 0)
  assert.equal(built.resolvers.size, 0)
})

test('the user sees a short localized notice only when degraded', () => {
  const sent: Loose[] = []
  assert.equal(applyToolPolicyNotice(false, 'hi', (e: Loose) => sent.push(e), 'en'), 'hi')
  assert.equal(sent.length, 0)
  const out = applyToolPolicyNotice(true, 'hi', (e: Loose) => sent.push(e), 'en')
  assert.match(out, /temporarily unavailable/)
  assert.equal(sent[0].code, 'tool_policy_unavailable')
  assert.match(applyToolPolicyNotice(true, '', () => {}, 'pt'), /temporariamente indisponíveis/)
  assert.match(applyToolPolicyNotice(true, '', () => {}, 'es'), /temporalmente/)
})

test('QA r1: an older overlapping read finishing last never replaces a newer last-known-good', async () => {
  let older!: (v: Record<string, boolean>) => void
  let newer!: (v: Record<string, boolean>) => void
  const a = readToolPolicy('a@example.com', 't', { ...base, get: () => new Promise((r) => (older = r)) })
  const b = readToolPolicy('a@example.com', 't', { ...base, get: () => new Promise((r) => (newer = r)) })
  await new Promise((r) => setImmediate(r))
  newer({ uc: false })
  await b
  older({ uc: true })
  await a
  assert.equal((await readToolPolicy('a@example.com', 't', { ...base, get: rejects })).policy.uc, false)
})

test('QA r1: the last-known-good is scoped to the workspace, never answering for another', async () => {
  const prev = process.env.DATABRICKS_HOST
  try {
    process.env.DATABRICKS_HOST = 'https://ws-a.example.com'
    await readToolPolicy('a@example.com', 't', { ...base, get: async () => ({ python: true }) })
    process.env.DATABRICKS_HOST = 'https://ws-b.example.com'
    const r = await readToolPolicy('a@example.com', 't', { ...base, get: rejects })
    assert.equal(r.source, 'fail-closed')
  } finally {
    if (prev === undefined) delete process.env.DATABRICKS_HOST
    else process.env.DATABRICKS_HOST = prev
  }
})
