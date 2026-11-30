// Lakebase project UID for the Costs query: env wins, else GET projects/<name> with
// the app token, cached; a failure never throws.
//   node --test server/lakebaseProject.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveLakebaseProjectId, resetLakebaseProjectCache, projectPathOf, withLakebaseProject } from './lakebaseProject.ts'
import { setLogWriter } from './log.ts'

const ok = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200 })

test('projectPathOf: the project of a PG_ENDPOINT path', () => {
  assert.equal(projectPathOf('projects/ai-prism/branches/production/endpoints/primary'), 'projects/ai-prism')
  assert.equal(projectPathOf('projects/x'), 'projects/x')
  assert.equal(projectPathOf('nope'), null)
  assert.equal(projectPathOf(undefined), null)
})

test('the deploy-written UID wins and makes no call', async () => {
  resetLakebaseProjectCache()
  const fetchFn = (async () => assert.fail('no call')) as unknown as typeof fetch
  assert.equal(await resolveLakebaseProjectId({ AI_PRISM_LAKEBASE_PROJECT_ID: 'uid-1', PG_ENDPOINT: 'projects/a/branches/b' }, { fetchFn }), 'uid-1')
  assert.equal(await resolveLakebaseProjectId({ AI_PRISM_LAKEBASE_PROJECT_ID: "x'y" }), null)
})

test('resolves uid from the Lakebase API with the app token, cached for the process', async () => {
  resetLakebaseProjectCache()
  let n = 0
  const seen: string[] = []
  const fetchFn = (async (url: string, init: { headers: Record<string, string> }) => {
    n++
    seen.push(`${url} ${init.headers.Authorization}`)
    return ok({ name: 'projects/ai-prism', uid: 'f907969c-f838-48f8-9fc9-d55ce45019a6' })()
  }) as unknown as typeof fetch
  const env = { PG_ENDPOINT: 'projects/ai-prism/branches/production/endpoints/primary', DATABRICKS_HOST: 'ws.example.com' }
  const deps = { fetchFn, token: async () => 'tok-app' }
  assert.equal(await resolveLakebaseProjectId(env, deps), 'f907969c-f838-48f8-9fc9-d55ce45019a6')
  assert.equal(await resolveLakebaseProjectId(env, deps), 'f907969c-f838-48f8-9fc9-d55ce45019a6')
  assert.equal(n, 1)
  assert.equal(seen[0], 'https://ws.example.com/api/2.0/postgres/projects/ai-prism Bearer tok-app')
})

test('a failed lookup is null, never throws, and is retried only after the pause', async () => {
  resetLakebaseProjectCache()
  const prev = setLogWriter(() => {})
  try {
    let n = 0
    let t = 1_000
    const fetchFn = (async () => {
      n++
      return new Response('{}', { status: 403 })
    }) as unknown as typeof fetch
    const env = { PG_ENDPOINT: 'projects/p/branches/b/endpoints/e' }
    const deps = { fetchFn, token: async () => 'tok', now: () => t }
    assert.equal(await resolveLakebaseProjectId(env, deps), null)
    assert.equal(await resolveLakebaseProjectId(env, deps), null)
    assert.equal(n, 1)
    t += 6 * 60_000
    await resolveLakebaseProjectId(env, deps)
    assert.equal(n, 2)
    resetLakebaseProjectCache()
    assert.equal(await resolveLakebaseProjectId(env, { ...deps, token: async () => { throw new Error('boom') } }), null)
    assert.equal(await resolveLakebaseProjectId({}, deps), null, 'no PG_ENDPOINT, no guess')
  } finally {
    setLogWriter(prev)
  }
})

test('withLakebaseProject fills the env var without mutating the original', async () => {
  const env = { A: '1' }
  const out = await withLakebaseProject(env, async () => 'uid-9')
  assert.equal(out.AI_PRISM_LAKEBASE_PROJECT_ID, 'uid-9')
  assert.equal((env as Record<string, string>).AI_PRISM_LAKEBASE_PROJECT_ID, undefined)
  assert.equal(await withLakebaseProject(env, async () => null), env)
})
