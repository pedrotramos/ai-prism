import test from 'node:test'
import assert from 'node:assert/strict'
import {
  activateOwnedVariantGroup,
  historyWriteSql,
  insertOwnedToolCalls,
  ownedSessionSql,
  ownSessionSql,
  setOwnedGenieConversation,
  sessionAccessSql,
  sessionPostSql,
  sessionSettingsSql,
  setOwnedSkillEmbedding,
  upsertOwnedMessageEmbedding,
} from './ownerScopedWrites.ts'

// records every statement; rowCount is what the database would report
function fakeClient(rowCount = 1) {
  const calls: { sql: string; params: unknown[] }[] = []
  return {
    calls,
    async query(sql: string, params: unknown[]) {
      calls.push({ sql, params })
      return { rowCount, rows: [] }
    },
  }
}

test('every owner-scoped write binds the caller e-mail as a parameter', async () => {
  const c = fakeClient()
  await activateOwnedVariantGroup(c, 'ana@example.com', 10, 7)
  await upsertOwnedMessageEmbedding(c, 'ana@example.com', 3, 10, '[0.1,0.2]')
  await setOwnedSkillEmbedding(c, 'ana@example.com', 5, [0.1])
  await setOwnedGenieConversation(c, 'ana@example.com', 3, 'space', 'conv')
  assert.equal(c.calls.length, 4)
  for (const { sql, params } of c.calls) {
    assert.match(sql, /user_email|owner_email/, sql)
    assert.ok(params.includes('ana@example.com'), `missing caller param in: ${sql}`)
  }
})

test('the e-mail is never interpolated into the SQL text', async () => {
  const c = fakeClient()
  await activateOwnedVariantGroup(c, "x' OR '1'='1", 10, 7)
  assert.doesNotMatch(c.calls[0]!.sql, /OR '1'/)
  assert.ok(c.calls[0]!.params.includes("x' OR '1'='1"))
})

test('a variant activation is scoped to the variant group AND the owner', async () => {
  const c = fakeClient()
  await activateOwnedVariantGroup(c, 'ana@example.com', 10, 7)
  const { sql, params } = c.calls[0]!
  assert.match(sql, /m\.variant_group = \$2/)
  assert.match(sql, /os\.user_email = \$3/)
  assert.deepEqual(params, [10, 7, 'ana@example.com'])
})

test('tool calls go through an owned message, one row per trace entry, capped results', async () => {
  const c = fakeClient(1)
  const n = await insertOwnedToolCalls(c, 'ana@example.com', 42, [
    { id: 'c1', name: 'a', args: { q: 1 }, status: 'ok' },
    { name: 'b', status: 'error', result: 'x'.repeat(9000), durationMs: 4 },
  ])
  assert.equal(n, 2)
  assert.equal(c.calls.length, 2)
  for (const { sql } of c.calls) {
    assert.match(sql, /INSERT INTO chat_tool_calls/)
    assert.match(sql, /FROM chat_messages m/)
    assert.match(sql, /os\.user_email = \$10/)
  }
  assert.equal(c.calls[1]!.params[1], 1, 'seq increments')
  assert.equal((c.calls[1]!.params[6] as string).length, 8000, 'result capped')
})

test('an agent call\'s auth descriptor is stored with the tool call (only the card\'s fields); any other meta is NULL', async () => {
  const c = fakeClient(1)
  const auth = { source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'oauth_not_connected', taskId: 'task-9' }
  await insertOwnedToolCalls(c, 'ana@example.com', 42, [
    { id: 'c1', name: 'agent_a_crm', status: 'ok', agentMeta: auth },
    { id: 'c2', name: 'agent_a_crm', status: 'ok', agentMeta: { ...auth, state: 'ready' } },
    { id: 'c3', name: 'other', status: 'ok' },
  ])
  assert.deepEqual(JSON.parse(c.calls[0]!.params[12] as string), { source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'oauth_not_connected' })
  assert.equal(c.calls[1]!.params[12], null)
  assert.equal(c.calls[2]!.params[12], null)
  assert.match(c.calls[0]!.sql, /agent_meta/)
})

test('a foreign message writes nothing and the count says so', async () => {
  const n = await insertOwnedToolCalls(fakeClient(0), 'bia@example.com', 42, [{ name: 'a', status: 'ok' }])
  assert.equal(n, 0)
})

test('skill embeddings: only global rows or the caller own rows', async () => {
  const c = fakeClient()
  await setOwnedSkillEmbedding(c, 'ana@example.com', 5, [0.1])
  assert.match(c.calls[0]!.sql, /scope = 'global' OR \(scope = 'user' AND owner_email = \$3\)/)
})

// SH7: a personal chat is also reached through a LIVE share, by rank: read 1, post 2, history and settings 3. The sets are InitPlans
// (one subselect each, never a function call per row, ADR-0016); the project branch is untouched.
const live = (alias: string, rank: number) => `(${alias}.project_id IS NULL AND ${alias}.id = ANY ((SELECT ai_prism.aip_my_live_session_ids(${rank}))::bigint[]))`

test('ownedSessionSql (a write: rank 2): a personal chat of the caller, a project chat she is a member of (W2-3), or a chat shared live with edit or more (SH7)', () => {
  assert.equal(
    ownedSessionSql('m.session_id', '$2'),
    'EXISTS (SELECT 1 FROM chat_sessions os WHERE os.id = m.session_id AND ' +
      '((os.project_id IS NULL AND os.user_email = $2) OR ' +
      '(os.project_id IS NOT NULL AND os.project_id = ANY ((SELECT ai_prism.aip_my_project_ids())::bigint[])) OR ' +
      `${live('os', 2)}))`
  )
})

test('N4: membership is the per-statement set; role levels keep the rank (ADR-0016); the live ranks are sets too (SH7)', () => {
  assert.equal(
    sessionAccessSql('s', '$2'),
    '((s.project_id IS NULL AND s.user_email = $2) OR ' +
      '(s.project_id IS NOT NULL AND s.project_id = ANY ((SELECT ai_prism.aip_my_project_ids())::bigint[])) OR ' +
      `${live('s', 1)})`
  )
  assert.equal(
    sessionPostSql('s', '$2'),
    '((s.project_id IS NULL AND s.user_email = $2) OR ' +
      '(s.project_id IS NOT NULL AND s.project_id = ANY ((SELECT ai_prism.aip_my_project_ids())::bigint[])) OR ' +
      `${live('s', 2)})`
  )
  assert.equal(sessionSettingsSql('s', '$2'), `((s.user_email = $2 AND (s.project_id IS NULL OR s.project_id = ANY ((SELECT ai_prism.aip_my_project_ids())::bigint[]))) OR ${live('s', 3)})`)
  assert.equal(
    ownSessionSql('s', '$2'),
    '(s.user_email = $2 AND (s.project_id IS NULL OR s.project_id = ANY ((SELECT ai_prism.aip_my_project_ids())::bigint[])))'
  )
  assert.equal(
    historyWriteSql('s', '$2'),
    `((s.project_id IS NULL AND s.user_email = $2) OR (s.project_id IS NOT NULL AND ai_prism.aip_project_rank(s.project_id) >= 2) OR ${live('s', 3)})`
  )
})
