// The pure helpers of the A2A catalog card (agents-t10): codes to catalog keys, the form's own validation, the secret's variable name.
//   node --test client/src/components/agents/adminCatalogLogic.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { canEnable, catalogErrorKey, catalogStatusKey, formProblem, secretEnvName, strategyKey } from './adminCatalogLogic.ts'
import type { CatalogEntry } from './adminCatalogLogic.ts'

const entry = (over: Partial<CatalogEntry> = {}): CatalogEntry => ({ id: 1, slug: 'a', displayName: 'A', description: '', cardUrl: 'https://a.example.com/c', authStrategy: 'databricks-obo', providerId: null, configStatus: 'ok', configErrorCode: null, enabled: false, streaming: true, skills: [], runsAs: 'invoker', secretConfigured: null, createdAt: 1, updatedAt: 1, ...over })

test('only a code the card knows is shown; anything else is the generic message', () => {
  assert.equal(catalogErrorKey('blocked_url'), 'agents.catalog.error.blocked_url')
  assert.equal(catalogErrorKey('not_ready'), 'agents.catalog.error.not_ready')
  assert.equal(catalogErrorKey('<script>'), 'agents.catalog.error.internal_error')
  assert.equal(catalogStatusKey('needs_secret'), 'agents.catalog.status.needs_secret')
  assert.equal(catalogStatusKey('weird'), 'agents.catalog.status.pending')
  assert.equal(strategyKey('app-credential'), 'agents.catalog.strategy.app')
})

test('the form is checked as the server checks it', () => {
  const f = { cardUrl: 'https://a.example.com/c', authStrategy: 'databricks-obo' as const, providerId: '', displayName: '' }
  assert.equal(formProblem(f), null)
  assert.equal(formProblem({ ...f, cardUrl: '  ' }), 'invalid_card_url')
  assert.equal(formProblem({ ...f, authStrategy: 'app-credential' }), 'provider_required')
  assert.equal(formProblem({ ...f, authStrategy: 'app-credential', providerId: 'Bad Name' }), 'invalid_provider')
  assert.equal(formProblem({ ...f, authStrategy: 'app-credential', providerId: 'crm-prod' }), null)
})

test('the secret variable name matches the server rule', () => {
  assert.equal(secretEnvName('crm-prod'), 'A2A_APP_CRED_CRM_PROD')
})

test('an entry can be turned on only when its card is ok and, for app-credential, the app holds the secret', () => {
  assert.equal(canEnable(entry()), true)
  assert.equal(canEnable(entry({ configStatus: 'invalid_card' })), false)
  assert.equal(canEnable(entry({ authStrategy: 'app-credential', secretConfigured: false })), false)
  assert.equal(canEnable(entry({ authStrategy: 'app-credential', secretConfigured: true })), true)
})
