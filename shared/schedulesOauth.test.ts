// The offline grant's constants (sched-g-t2, design-schedules-jobs.md §15.4, D-3): the scope allowlist is an invariant, so it is tested as one.
import test from 'node:test'
import assert from 'node:assert/strict'

import { AUTHORIZE_ENDPOINT_PATH, BASE_SCOPES, EXPIRING_WINDOW_DAYS, FORBIDDEN_SCOPES, OFFLINE_SCOPES, REFRESH_TTL_MINUTES, SCIM_ME_PATH, SCOPE_ALIASES, SESSION_LIFETIME_MINUTES, TOKEN_ENDPOINT_PATH } from './schedulesOauth.ts'

const forbids = (scope: string) => FORBIDDEN_SCOPES.some((f) => scope === f || scope.startsWith(`${f}.`) || scope.startsWith(`${f}:`))

test('OFFLINE_SCOPES is the exact allowlist of §15.4 and shares nothing with the forbidden set', () => {
  assert.deepEqual([...OFFLINE_SCOPES].sort(), ['ai-gateway', 'genie', 'iam.current-user:read', 'model-serving', 'sql', 'vector-search'])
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

test('the lifetime constants are the live ones (Q-l, Q-s): refresh 90 d sliding, absolute session 365 d, the banner 30 d before', () => {
  assert.equal(REFRESH_TTL_MINUTES, 129600)
  assert.equal(SESSION_LIFETIME_MINUTES, 525600)
  assert.equal(EXPIRING_WINDOW_DAYS, 30)
})

test('SCOPE_ALIASES maps the other vocabulary onto the canonical list, for COMPARISON only: every target is canonical and no alias is itself an offline scope', () => {
  for (const [alias, canonical] of Object.entries(SCOPE_ALIASES)) {
    assert.ok(OFFLINE_SCOPES.includes(canonical), `${alias} -> ${canonical}`)
    assert.ok(!OFFLINE_SCOPES.includes(alias))
    assert.equal(forbids(alias), false, `${alias} must not smuggle a forbidden scope`)
  }
  assert.equal(SCOPE_ALIASES['serving.serving-endpoints'], 'model-serving')
})
