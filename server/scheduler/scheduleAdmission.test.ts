// What a scheduled run may offer the model (v2-scope runner-t4, D49): the snapshot ∩ the tools the owner has enabled ∩ the admin's app-wide policy.
// A tool that fell out is DROPPED (the run goes on and notes it), never a failure; and as the app, a tool that needs the user's identity never gets in.
import test from 'node:test'
import assert from 'node:assert/strict'
import { admitScheduleTools } from './scheduleAdmission.ts'

const CAT = new Map([['main.default.db', { credentialClass: 'databricks' }], ['main.default.user', { credentialClass: 'per_user' }]])
const ctx = (over: Record<string, unknown> = {}) => ({ toolPolicy: {}, catalog: CAT, ownerEnabled: null, identity: 'app_sp' as const, ...over })

test('snapshot ∩ owner-enabled ∩ admin policy', () => {
  const r = admitScheduleTools(['web_search', 'artifact:deck', 'generate_image'], ctx({ ownerEnabled: new Set(['web_search', 'artifact:deck']), toolPolicy: { 'image-gen': false } }))
  assert.deepEqual(r.turnToolRefs, ['web-search', 'artifact:deck'])
  assert.deepEqual(r.dropped, [{ tool: 'generate_image', reason: 'owner_disabled' }])
  const policy = admitScheduleTools(['web_search', 'generate_image'], ctx({ toolPolicy: { 'image-gen': false } }))
  assert.deepEqual(policy.turnToolRefs, ['web-search'])
  assert.deepEqual(policy.dropped, [{ tool: 'generate_image', reason: 'policy_off' }])
})

test('an unreadable policy fails closed: every group is off', () => {
  const r = admitScheduleTools(['web_search', 'artifact:deck'], ctx({ toolPolicy: null }))
  assert.deepEqual(r.turnToolRefs, ['artifact:deck'], 'artifacts have no policy group; web search does')
  assert.deepEqual(r.dropped.map((d) => d.tool), ['web_search'])
})

test('as the app, a tool that needs the user is dropped even when everything else allows it (defence in depth)', () => {
  const r = admitScheduleTools(['web_search', 'genie_one', 'mcp:main.default.db', 'mcp:main.default.user'], ctx())
  assert.deepEqual(r.turnToolRefs, ['web-search'])
  assert.deepEqual(r.dropped.map((d) => [d.tool, d.reason]), [['genie_one', 'needs_user_identity'], ['mcp:main.default.db', 'needs_user_identity'], ['mcp:main.default.user', 'needs_user_identity']])
})

test('as the owner on a visit, a data tool is admitted when the policy and the catalog allow it', () => {
  const r = admitScheduleTools(['genie_one', 'mcp:main.default.db', 'mcp:main.default.user', 'mcp:main.default.gone'], ctx({ identity: 'user' }))
  assert.deepEqual(r.turnToolRefs, ['genie-one', 'mcp-external:main.default.db'])
  assert.deepEqual(r.dropped.map((d) => [d.tool, d.reason]), [['mcp:main.default.user', 'mcp_class_refused'], ['mcp:main.default.gone', 'mcp_not_in_catalog']])
})

test('an unknown tool is dropped, never admitted', () => {
  const r = admitScheduleTools(['rm_rf' as never], ctx())
  assert.deepEqual(r.turnToolRefs, [])
  assert.deepEqual(r.dropped, [{ tool: 'rm_rf', reason: 'tool_not_allowed' }])
})
