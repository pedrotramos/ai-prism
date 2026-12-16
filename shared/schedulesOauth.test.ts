// The offline grant's constants (sched-g-t2, design-schedules-jobs.md §15.4, D-3): the scope allowlist is an invariant, so it is tested as one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { AUTHORIZE_ENDPOINT_PATH, BASE_SCOPES, FORBIDDEN_SCOPES, OFFLINE_SCOPES, REFRESH_TTL_MINUTES, SCIM_ME_PATH, SCOPE_ALIASES, SESSION_LIFETIME_MINUTES, isForbiddenScope, normalizeScope, TOKEN_ENDPOINT_PATH } from './schedulesOauth.ts'

const forbids = isForbiddenScope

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

// ---- sched-g-t6: the deploy scripts carry exactly these scopes (design §15.4 lint) ----------------------------------------------------------------
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
function shScopes(): string[] {
  const m = /^SCOPES=\(([^)]*)\)/m.exec(read('scripts/schedules-oauth.sh'))
  if (!m) throw new Error('scripts/schedules-oauth.sh must declare SCOPES=( ... )')
  return (m[1] ?? '').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean)
}
function ps1Scopes(): string[] {
  const m = /^\$Scopes\s*=\s*@\(([^)]*)\)/m.exec(read('scripts/schedules-oauth.ps1'))
  if (!m) throw new Error('scripts/schedules-oauth.ps1 must declare $Scopes = @( ... )')
  return [...(m[1] ?? '').matchAll(/'([^']+)'/g)].map((x) => String(x[1]))
}
function bundleScopes(): string[] {
  const yml = read('databricks.yml')
  const start = yml.indexOf('user_api_scopes:')
  const end = yml.indexOf('resources:', start)
  return yml.slice(start, end).split('\n').map((l) => l.replace(/#.*/, '').trim()).filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim())
}
const sorted = (a: readonly string[]) => [...a].sort()

test('the forbidden set refuses all-apis, jobs*, workspace*, sandbox, apps, clusters*, pipelines*, files*, postgres', () => {
  for (const s of ['all-apis', 'jobs', 'jobs.jobs', 'workspace', 'workspace.workspace', 'sandbox', 'apps', 'clusters', 'pipelines.pipelines', 'files', 'files.files', 'postgres']) assert.equal(isForbiddenScope(s), true, s)
  for (const s of ['sql', 'genie', 'ai-gateway', 'jobsearch-not-a-real-scope']) assert.equal(isForbiddenScope(s), false, s)
})

test('scripts/schedules-oauth.sh and .ps1 carry exactly OFFLINE_SCOPES ∪ BASE_SCOPES', () => {
  const want = sorted([...OFFLINE_SCOPES, ...BASE_SCOPES])
  assert.deepEqual(sorted(shScopes()), want)
  assert.deepEqual(sorted(ps1Scopes()), want)
})

test('OFFLINE_SCOPES is a subset of the bundle user_api_scopes (plus the implicit identity scope)', () => {
  // SCOPE_ALIASES is for comparison only: the bundle's vocabulary maps to the canonical one
  const have = new Set([...bundleScopes(), 'iam.current-user:read'].map(normalizeScope))
  for (const s of OFFLINE_SCOPES) assert.ok(have.has(s), `${s} is not in databricks.yml user_api_scopes (after the alias map)`)
})

// ---- sched-g-t6 (design §15.19.2, §15.19.4): the integration policy and the canonical scope vocabulary ----------------------------------------------
test('the policy numbers live once: refresh 90 days sliding, absolute 365 days (D-6′)', () => {
  assert.equal(REFRESH_TTL_MINUTES, 129600)
  assert.equal(SESSION_LIFETIME_MINUTES, 525600)
  assert.ok(SESSION_LIFETIME_MINUTES >= REFRESH_TTL_MINUTES, 'single-use refresh tokens require absolute >= refresh TTL')
})

test('scripts/schedules-oauth.sh and .ps1 carry the policy numbers of the constants (lint)', () => {
  const sh = read('scripts/schedules-oauth.sh')
  const ps1 = read('scripts/schedules-oauth.ps1')
  for (const [name, text] of [['sh', sh], ['ps1', ps1]] as const) {
    assert.match(text, new RegExp(`\\b${REFRESH_TTL_MINUTES}\\b`), `${name}: refresh TTL`)
    assert.match(text, new RegExp(`\\b${SESSION_LIFETIME_MINUTES}\\b`), `${name}: absolute session lifetime`)
    assert.match(text, /absolute_session_lifetime_in_minutes/, `${name}: the absolute lifetime is part of the policy`)
  }
})

test('the canonical vocabulary drops dashboards.genie; the aliases map the bundle vocabulary onto it, for comparison only', () => {
  assert.ok(!OFFLINE_SCOPES.includes('dashboards.genie'))
  assert.equal(normalizeScope('serving.serving-endpoints'), 'model-serving')
  assert.equal(normalizeScope('vectorsearch.vector-search-indexes'), 'vector-search')
  assert.equal(normalizeScope('vectorsearch.vector-search-endpoints'), 'vector-search')
  assert.equal(normalizeScope('dashboards.genie'), 'genie')
  assert.equal(normalizeScope('sql'), 'sql')
  assert.ok(Object.isFrozen(SCOPE_ALIASES))
  for (const canon of Object.values(SCOPE_ALIASES)) assert.ok(OFFLINE_SCOPES.includes(canon) || canon === 'genie', `${canon} is not canonical`)
})
