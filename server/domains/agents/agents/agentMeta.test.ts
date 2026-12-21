// agents-t11: the part of an agent call's meta that is stored with the tool call, so the "Autorizar" card is still there after the thread reloads.
// Only an A2A call that ended auth_required for a well-formed provider is kept, and only the five fields the card reads: never a task id, a cost, or text.
//
//   node --test server/domains/agents/agents/agentMeta.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { persistableAgentMeta } from './agentMeta.ts'

const meta = (over: Record<string, unknown> = {}) => ({ source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'oauth_expired', taskId: 'task-9', costUsd: 0.4, contextLost: true, ...over })

test('the card\'s five fields and nothing else', () => {
  assert.deepEqual(persistableAgentMeta(meta()), { source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'oauth_expired' })
})

test('a reason outside the fixed set reads as not connected', () => {
  assert.equal(persistableAgentMeta(meta({ reason: 'whatever the remote said' }))?.reason, 'oauth_not_connected')
  assert.equal(persistableAgentMeta(meta({ reason: undefined }))?.reason, 'oauth_not_connected')
})

test('anything that is not an auth_required A2A call for a provider is not stored', () => {
  for (const m of [meta({ state: 'ready' }), meta({ state: 'no_access' }), meta({ source: 'studio', key: 'studio:3' }), meta({ provider: undefined }), meta({ provider: 'CRM!' }), meta({ provider: 5 }), meta({ key: 'a2a:x' }), meta({ key: 'a2a:3/../x' }), null, undefined, 'x', 7, [], {}]) {
    assert.equal(persistableAgentMeta(m), null, JSON.stringify(m))
  }
})
