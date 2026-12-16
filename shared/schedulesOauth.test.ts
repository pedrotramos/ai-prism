// sched-g-t6 lint (design §15.4 "Scopes (an invariant for every brief)"): the scope lists are constants only, the
// deploy scripts carry exactly OFFLINE_SCOPES ∪ BASE_SCOPES, nothing forbidden, and every offline scope is one the app already has.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BASE_SCOPES, FORBIDDEN_SCOPES, OFFLINE_SCOPES, isForbiddenScope } from './schedulesOauth.ts'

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

test('the constants: base scopes are openid/email/offline_access, offline scopes are a non-empty allowlist, no overlap with the forbidden set', () => {
  assert.deepEqual(sorted(BASE_SCOPES), ['email', 'offline_access', 'openid'])
  assert.ok(OFFLINE_SCOPES.length > 0)
  assert.equal(new Set(OFFLINE_SCOPES).size, OFFLINE_SCOPES.length)
  for (const s of [...OFFLINE_SCOPES, ...BASE_SCOPES]) assert.equal(isForbiddenScope(s), false, `${s} is forbidden`)
})

test('the forbidden set refuses all-apis, jobs*, workspace*, sandbox, apps, clusters*, pipelines*, files*, postgres', () => {
  for (const s of ['all-apis', 'jobs', 'jobs.jobs', 'workspace', 'workspace.workspace', 'sandbox', 'apps', 'clusters', 'pipelines.pipelines', 'files', 'files.files', 'postgres']) {
    assert.equal(isForbiddenScope(s), true, s)
  }
  assert.ok(FORBIDDEN_SCOPES.includes('all-apis'))
  for (const s of ['sql', 'genie', 'ai-gateway', 'jobsearch-not-a-real-scope']) assert.equal(isForbiddenScope(s), false, s)
})

test('scripts/schedules-oauth.sh and .ps1 carry exactly OFFLINE_SCOPES ∪ BASE_SCOPES', () => {
  const want = sorted([...OFFLINE_SCOPES, ...BASE_SCOPES])
  assert.deepEqual(sorted(shScopes()), want)
  assert.deepEqual(sorted(ps1Scopes()), want)
})

test('OFFLINE_SCOPES is a subset of the bundle user_api_scopes (plus the implicit identity scope)', () => {
  const have = new Set([...bundleScopes(), 'iam.current-user:read'])
  for (const s of OFFLINE_SCOPES) assert.ok(have.has(s), `${s} is not in databricks.yml user_api_scopes`)
})
