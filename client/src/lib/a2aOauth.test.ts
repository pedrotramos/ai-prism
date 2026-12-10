// agents-t11: what the client does with the per-user OAuth of an A2A agent. Pure logic: when a tool call becomes an "Autorizar" card, which words it
// shows for each reason, the URL the Authorize button opens, and how the page reads the app's own return from the provider (`/?a2a_oauth=…`).
//
//   node --test client/src/lib/a2aOauth.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { authCardFor, OAUTH_RETURN_PARAMS, parseOauthReturn, reasonKey, startPath } from './a2aOauth.ts'

const call = (meta: Record<string, unknown> | undefined, over: Record<string, unknown> = {}) => ({ id: 't1', name: 'agent_a_crm', status: 'ok', meta, ...over })

test('authCardFor: only an A2A call that ended auth_required for a provider is a card', () => {
  assert.deepEqual(authCardFor(call({ source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'oauth_not_connected' })), { key: 'a2a:3', provider: 'crm', reason: 'oauth_not_connected' })
  assert.equal(authCardFor(call({ source: 'a2a', key: 'a2a:3', state: 'ready', provider: 'crm' })), null)
  assert.equal(authCardFor(call({ source: 'a2a', key: 'a2a:3', state: 'auth_required' })), null, 'a 401 of an obo agent has no provider to connect')
  assert.equal(authCardFor(call({ source: 'studio', key: 'studio:3', state: 'auth_required', provider: 'crm' })), null)
  assert.equal(authCardFor(call(undefined)), null)
  assert.equal(authCardFor(null), null)
  assert.equal(authCardFor(call({ source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'CRM!' })), null, 'never builds a URL from a malformed id')
  assert.equal(authCardFor(call({ source: 'a2a', key: 'a2a:../x', state: 'auth_required', provider: 'crm' })), null)
  assert.deepEqual(authCardFor(call({ source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'whatever' }))?.reason, 'oauth_not_connected', 'an unknown reason reads as not connected')
})

test('reasonKey: each reason has its own words, an unknown one falls back', () => {
  assert.equal(reasonKey('oauth_not_connected'), 'agents.a2aOauth.reason.oauth_not_connected')
  assert.equal(reasonKey('oauth_expired'), 'agents.a2aOauth.reason.oauth_expired')
  assert.equal(reasonKey('oauth_rejected'), 'agents.a2aOauth.reason.oauth_rejected')
  assert.equal(reasonKey('oauth_provider_missing'), 'agents.a2aOauth.reason.oauth_provider_missing')
  assert.equal(reasonKey('x'), 'agents.a2aOauth.reason.oauth_not_connected')
})

test('startPath: the provider and the agent, encoded; a bad provider has no path', () => {
  assert.equal(startPath('crm', 'a2a:3'), '/api/a2a/oauth/crm/start?agent=a2a%3A3')
  assert.equal(startPath('crm'), '/api/a2a/oauth/crm/start')
  assert.equal(startPath('../x'), null)
})

test('parseOauthReturn: the app\'s own return, nothing else', () => {
  assert.deepEqual(parseOauthReturn('?a2a_oauth=ok&provider=crm'), { status: 'ok', provider: 'crm', code: null })
  assert.deepEqual(parseOauthReturn('?a2a_oauth=error&provider=crm&code=denied'), { status: 'error', provider: 'crm', code: 'denied' })
  assert.deepEqual(parseOauthReturn('?a2a_oauth=error&provider=unknown&code=state_used'), { status: 'error', provider: 'unknown', code: 'state_used' })
  assert.equal(parseOauthReturn(''), null)
  assert.equal(parseOauthReturn('?a2a_oauth=maybe&provider=crm'), null)
  assert.equal(parseOauthReturn('?a2a_oauth=ok&provider=%3Cscript%3E'), null)
  assert.deepEqual(parseOauthReturn('?a2a_oauth=error&provider=crm&code=<b>'), { status: 'error', provider: 'crm', code: 'unknown' }, 'a code outside the fixed set is never shown')
  assert.deepEqual([...OAUTH_RETURN_PARAMS].sort(), ['a2a_oauth', 'code', 'provider'])
})
