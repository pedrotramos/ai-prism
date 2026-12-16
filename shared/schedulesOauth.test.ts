// The offline grant's constants (sched-g-t2, design-schedules-jobs.md §15.4, D-3): the scope allowlist is an invariant, so it is tested as one.
import test from 'node:test'
import assert from 'node:assert/strict'

import { AUTHORIZE_ENDPOINT_PATH, BASE_SCOPES, FORBIDDEN_SCOPES, OFFLINE_SCOPES, SCIM_ME_PATH, TOKEN_ENDPOINT_PATH } from './schedulesOauth.ts'

const forbids = (scope: string) => FORBIDDEN_SCOPES.some((f) => scope === f || scope.startsWith(`${f}.`) || scope.startsWith(`${f}:`))

test('OFFLINE_SCOPES is the exact allowlist of §15.4 and shares nothing with the forbidden set', () => {
  assert.deepEqual([...OFFLINE_SCOPES].sort(), ['ai-gateway', 'dashboards.genie', 'genie', 'iam.current-user:read', 'model-serving', 'sql', 'vector-search'])
  for (const s of OFFLINE_SCOPES) assert.equal(forbids(s), false, `${s} must not be forbidden`)
  for (const s of BASE_SCOPES) assert.equal(forbids(s), false)
  assert.deepEqual([...BASE_SCOPES], ['openid', 'email', 'offline_access'])
})

test('FORBIDDEN_SCOPES names every scope that can write or run code as the user (D-3)', () => {
  for (const s of ['all-apis', 'jobs', 'workspace', 'sandbox', 'files', 'apps', 'clusters', 'pipelines', 'postgres']) assert.ok(FORBIDDEN_SCOPES.includes(s), s)
  assert.ok(Object.isFrozen(FORBIDDEN_SCOPES) && Object.isFrozen(OFFLINE_SCOPES) && Object.isFrozen(BASE_SCOPES))
})

test('the endpoint paths are paths, not URLs: the host comes from the deployment', () => {
  for (const p of [TOKEN_ENDPOINT_PATH, AUTHORIZE_ENDPOINT_PATH, SCIM_ME_PATH]) assert.match(p, /^\/[a-zA-Z0-9/._-]+$/)
  assert.equal(TOKEN_ENDPOINT_PATH, '/oidc/v1/token')
})
