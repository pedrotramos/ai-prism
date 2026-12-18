// The pure helpers of the A2A catalog card (agents-t10): codes to catalog keys, the form's own validation, the secret's variable name.
//   node --test client/src/components/agents/adminCatalogLogic.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { canEnable, catalogErrorKey, catalogStatusKey, formProblem, providerErrorKey, secretIssueKey, splitList, strategyKey } from './adminCatalogLogic.ts'
import type { CatalogEntry } from './adminCatalogLogic.ts'

const entry = (over: Partial<CatalogEntry> = {}): CatalogEntry => ({ id: 1, slug: 'a', displayName: 'A', description: '', cardUrl: 'https://a.example.com/c', authStrategy: 'databricks-obo', providerId: null, configStatus: 'ok', configErrorCode: null, enabled: false, streaming: true, skills: [], runsAs: 'invoker', secretRef: null, grant: null, createdAt: 1, updatedAt: 1, ...over })

test('only a code the card knows is shown; anything else is the generic message', () => {
  assert.equal(catalogErrorKey('blocked_url'), 'agents.catalog.error.blocked_url')
  assert.equal(catalogErrorKey('not_ready'), 'agents.catalog.error.not_ready')
  assert.equal(catalogErrorKey('<script>'), 'agents.catalog.error.internal_error')
  assert.equal(catalogStatusKey('needs_secret'), 'agents.catalog.status.needs_secret')
  assert.equal(catalogStatusKey('weird'), 'agents.catalog.status.pending')
  assert.equal(strategyKey('app-credential'), 'agents.catalog.strategy.app')
})

test('the form is checked as the server checks it', () => {
  const f = { cardUrl: 'https://a.example.com/c', authStrategy: 'databricks-obo' as const, providerId: '', secretRef: '', displayName: '' }
  assert.equal(formProblem(f), null)
  assert.equal(formProblem({ ...f, cardUrl: '  ' }), 'invalid_card_url')
  assert.equal(formProblem({ ...f, authStrategy: 'app-credential' }), 'secret_ref_required')
  for (const bad of ['a.b', 'a.b.*', 'a.b.c.d', 'main.x.y?z']) assert.equal(formProblem({ ...f, authStrategy: 'app-credential', secretRef: bad }), 'invalid_secret_ref', bad)
  assert.equal(formProblem({ ...f, authStrategy: 'app-credential', secretRef: 'main.agents.crm_key' }), null)
  assert.equal(formProblem({ ...f, authStrategy: 'oauth2-user' }), 'provider_required')
  assert.equal(formProblem({ ...f, authStrategy: 'oauth2-user', providerId: 'Bad Name' }), 'invalid_provider')
})

test('an entry is turned on only when its checks were ok; an app secret problem names its message', () => {
  assert.equal(canEnable(entry()), true)
  assert.equal(canEnable(entry({ configStatus: 'invalid_card' })), false)
  assert.equal(canEnable(entry({ authStrategy: 'app-credential', configStatus: 'secret_forbidden' })), false)
  assert.equal(secretIssueKey(entry({ authStrategy: 'app-credential', configStatus: 'secret_forbidden' })), 'agents.catalog.secretIssue.secret_forbidden')
  assert.equal(secretIssueKey(entry({ authStrategy: 'app-credential', configStatus: 'ok' })), null)
  assert.equal(secretIssueKey(entry({ configStatus: 'needs_secret' })), null)
})

test('provider forms: lists are split on spaces, commas and lines, deduplicated; every error code has its own key', () => {
  assert.deepEqual(splitList('read  write,read\napi.example.com'), ['read', 'write', 'api.example.com'])
  assert.deepEqual(splitList('  '), [])
  assert.equal(providerErrorKey('invalid_host_patterns'), 'agents.a2aOauth.admin.error.invalid_host_patterns')
  assert.equal(providerErrorKey('<script>'), 'agents.a2aOauth.admin.error.internal_error')
  assert.equal(catalogErrorKey('unknown_provider'), 'agents.catalog.error.unknown_provider')
  assert.equal(catalogErrorKey('provider_host_mismatch'), 'agents.catalog.error.provider_host_mismatch')
  assert.equal(catalogStatusKey('provider_missing'), 'agents.catalog.status.provider_missing')
})
