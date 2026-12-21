// GET /api/artifacts: the pure part (query validation and the keyset cursor). ui-polish-r3 SH3 (design P3).
//
//   node --test server/domains/artifacts/artifactsList.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { ARTIFACT_KINDS, decodeArtifactCursor, encodeArtifactCursor, parseArtifactsQuery } from './artifactsList.ts'

const ok = (q: Record<string, unknown>) => {
  const r = parseArtifactsQuery(q)
  assert.equal(r.ok, true, JSON.stringify(r))
  return r as Extract<ReturnType<typeof parseArtifactsQuery>, { ok: true }>
}
const bad = (q: Record<string, unknown>) => {
  const r = parseArtifactsQuery(q)
  assert.equal(r.ok, false, JSON.stringify(r))
  return r as Extract<ReturnType<typeof parseArtifactsQuery>, { ok: false }>
}

test('the four artifact kinds, in the design order', () => {
  assert.deepEqual([...ARTIFACT_KINDS], ['deck', 'spreadsheet', 'document', 'image'])
})

test('defaults: every kind, scope mine, 30 items, no search, no cursor', () => {
  const r = ok({})
  assert.equal(r.kind, null)
  assert.equal(r.scope, 'mine')
  assert.equal(r.limit, 30)
  assert.equal(r.q, null)
  assert.equal(r.cursor, null)
})

test('kind and scope are whitelisted', () => {
  assert.equal(ok({ kind: 'deck' }).kind, 'deck')
  assert.equal(ok({ scope: 'projects' }).scope, 'projects')
  assert.deepEqual(bad({ kind: 'pdf' }), { ok: false, status: 400, error: 'invalid_kind' })
  assert.deepEqual(bad({ kind: ['deck', 'image'] }), { ok: false, status: 400, error: 'invalid_kind' })
  assert.deepEqual(bad({ scope: 'everyone' }), { ok: false, status: 400, error: 'invalid_scope' })
})

test('the shared scopes (SH6) are served: shared_with_me and shared_by_me parse like any other scope', () => {
  for (const scope of ['shared_with_me', 'shared_by_me']) assert.equal(ok({ scope }).scope, scope)
  assert.deepEqual(bad({ scope: 'shared_with_everyone' }), { ok: false, status: 400, error: 'invalid_scope' })
})

test('scope=all ("Todos os acessíveis", V6) parses; the server default stays `mine`', () => {
  assert.equal(ok({ scope: 'all' }).scope, 'all')
  assert.equal(ok({}).scope, 'mine')
  assert.deepEqual(bad({ scope: 'ALL' }), { ok: false, status: 400, error: 'invalid_scope' })
})

test('limit: an integer 1..50, above 50 is clamped, anything else is 400', () => {
  assert.equal(ok({ limit: '10' }).limit, 10)
  assert.equal(ok({ limit: '50' }).limit, 50)
  assert.equal(ok({ limit: '500' }).limit, 50)
  for (const limit of ['0', '-3', '1.5', 'abc', '']) assert.deepEqual(bad({ limit }), { ok: false, status: 400, error: 'invalid_limit' }, limit)
})

test('the title search is trimmed, capped at 100 characters, and empty means none', () => {
  assert.equal(ok({ q: '  deck  ' }).q, 'deck')
  assert.equal(ok({ q: '   ' }).q, null)
  assert.deepEqual(bad({ q: 'x'.repeat(101) }), { ok: false, status: 400, error: 'invalid_query' })
})

test('the cursor round-trips with microsecond precision, and the kind and id of the last row', () => {
  const c = { ts: '2026-11-30T12:00:00.123456Z', kind: 'spreadsheet', id: '4242' } as const
  const s = encodeArtifactCursor(c)
  assert.match(s, /^[A-Za-z0-9_-]+$/)
  assert.deepEqual(decodeArtifactCursor(s), c)
  assert.deepEqual(ok({ cursor: s }).cursor, c)
})

test('a cursor that is not ours is 400 invalid_cursor, never a SQL error', () => {
  const forged = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  for (const cursor of ['x', 'not base64 !!', forged({ ts: 'now', kind: 'deck', id: '1' }), forged({ ts: '2026-11-30T12:00:00Z', kind: 'users', id: '1' }), forged({ ts: '2026-11-30T12:00:00Z', kind: 'deck', id: '1; DROP TABLE x' }), 'a'.repeat(400)]) {
    assert.deepEqual(bad({ cursor }), { ok: false, status: 400, error: 'invalid_cursor' }, cursor.slice(0, 20))
  }
})

test('projectId (F6): a bigint string, only with scope=projects; absent by default', () => {
  assert.equal(ok({ scope: 'projects' }).projectId, null)
  assert.equal(ok({ scope: 'projects', projectId: '42' }).projectId, '42')
  assert.equal(ok({ scope: 'projects', projectId: '007' }).projectId, '7', 'normalised, never a padded string')
  for (const projectId of ['', 'abc', '-1', '1.5', '1e3', ' 1', '9'.repeat(19), '0', ['1', '2']]) {
    assert.deepEqual(bad({ scope: 'projects', projectId }), { ok: false, status: 400, error: 'invalid_project_id' }, JSON.stringify(projectId))
  }
})

test('projectId (F6) is refused outside scope=projects: it never widens or switches another scope', () => {
  for (const scope of [undefined, 'mine', 'all', 'shared_with_me', 'shared_by_me']) {
    assert.deepEqual(bad({ ...(scope ? { scope } : {}), projectId: '1' }), { ok: false, status: 400, error: 'invalid_project_id' }, String(scope))
  }
})
