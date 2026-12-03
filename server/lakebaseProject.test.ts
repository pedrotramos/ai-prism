// Lakebase project + branch UIDs for the Costs query: env wins, else GET
// projects/<p> and projects/<p>/branches/<b> with the app token, cached; a
// failure never throws and never guesses.
//   node --test server/lakebaseProject.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveLakebaseIds, resetLakebaseProjectCache, projectPathOf, branchPathOf, withLakebaseProject } from './lakebaseProject.ts'
import { setLogWriter } from './log.ts'

const EP = 'projects/ai-prism/branches/preview-41xv8/endpoints/primary'

test('projectPathOf / branchPathOf: the parts of a PG_ENDPOINT path', () => {
  assert.equal(projectPathOf(EP), 'projects/ai-prism')
  assert.equal(branchPathOf(EP), 'projects/ai-prism/branches/preview-41xv8')
  assert.equal(branchPathOf('projects/x/branches/b'), 'projects/x/branches/b')
  assert.equal(projectPathOf('projects/x'), 'projects/x')
  assert.equal(branchPathOf('projects/x'), null, 'no branch in the path: no guess')
  assert.equal(projectPathOf('nope'), null)
  assert.equal(branchPathOf(undefined), null)
})

test('deploy-written ids win and make no call; an invalid one is null, not resolved', async () => {
  resetLakebaseProjectCache()
  const fetchFn = (async () => assert.fail('no call')) as unknown as typeof fetch
  const env = { AI_PRISM_LAKEBASE_PROJECT_ID: 'uid-1', AI_PRISM_LAKEBASE_BRANCH_ID: 'br-1', PG_ENDPOINT: EP }
  assert.deepEqual(await resolveLakebaseIds(env, { fetchFn }), { project: 'uid-1', branch: 'br-1' })
  assert.deepEqual(await resolveLakebaseIds({ AI_PRISM_LAKEBASE_PROJECT_ID: "x'y", AI_PRISM_LAKEBASE_BRANCH_ID: 'br 1', PG_ENDPOINT: EP }, { fetchFn }), { project: null, branch: null })
})

test('resolves project and branch uid from the Lakebase API with the app token, cached for the process', async () => {
  resetLakebaseProjectCache()
  const seen: string[] = []
  const fetchFn = (async (url: string, init: { headers: Record<string, string> }) => {
    seen.push(`${url} ${init.headers.Authorization}`)
    const uid = url.endsWith('/branches/preview-41xv8') ? 'br-shiny-bird-d1tlcpc9' : 'f907969c-f838-48f8-9fc9-d55ce45019a6'
    return new Response(JSON.stringify({ uid }), { status: 200 })
  }) as unknown as typeof fetch
  const env = { PG_ENDPOINT: EP, DATABRICKS_HOST: 'ws.example.com' }
  const deps = { fetchFn, token: async () => 'tok-app' }
  const want = { project: 'f907969c-f838-48f8-9fc9-d55ce45019a6', branch: 'br-shiny-bird-d1tlcpc9' }
  assert.deepEqual(await resolveLakebaseIds(env, deps), want)
  assert.deepEqual(await resolveLakebaseIds(env, deps), want)
  assert.deepEqual(seen.sort(), [
    'https://ws.example.com/api/2.0/postgres/projects/ai-prism Bearer tok-app',
    'https://ws.example.com/api/2.0/postgres/projects/ai-prism/branches/preview-41xv8 Bearer tok-app',
  ])
})

test('preview and live resolve to their own branch of the same project', async () => {
  resetLakebaseProjectCache()
  const fetchFn = (async (url: string) =>
    new Response(JSON.stringify({ uid: url.endsWith('/production') ? 'br-prod' : url.endsWith('/preview-41xv8') ? 'br-prev' : 'proj-uid' }), { status: 200 })) as unknown as typeof fetch
  const deps = { fetchFn, token: async () => 't' }
  const prev = await resolveLakebaseIds({ PG_ENDPOINT: 'projects/ai-prism/branches/preview-41xv8/endpoints/e' }, deps)
  const live = await resolveLakebaseIds({ PG_ENDPOINT: 'projects/ai-prism/branches/production/endpoints/e' }, deps)
  assert.equal(prev.project, live.project)
  assert.notEqual(prev.branch, live.branch)
})

test('a failed lookup is null for that id, never throws, and is retried only after the pause', async () => {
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
    assert.deepEqual(await resolveLakebaseIds(env, deps), { project: null, branch: null })
    assert.deepEqual(await resolveLakebaseIds(env, deps), { project: null, branch: null })
    assert.equal(n, 2, 'one lookup each for the project and the branch, then cached misses')
    t += 6 * 60_000
    await resolveLakebaseIds(env, deps)
    assert.equal(n, 4)
    resetLakebaseProjectCache()
    assert.deepEqual(await resolveLakebaseIds(env, { ...deps, token: async () => { throw new Error('boom') } }), { project: null, branch: null })
    assert.deepEqual(await resolveLakebaseIds({}, deps), { project: null, branch: null }, 'no PG_ENDPOINT, no guess')
    // project resolved, branch not: the branch stays null (the query then fails closed)
    resetLakebaseProjectCache()
    const half = (async (url: string) => (url.includes('/branches/') ? new Response('{}', { status: 500 }) : new Response(JSON.stringify({ uid: 'proj-uid' }), { status: 200 }))) as unknown as typeof fetch
    assert.deepEqual(await resolveLakebaseIds(env, { ...deps, fetchFn: half }), { project: 'proj-uid', branch: null })
  } finally {
    setLogWriter(prev)
  }
})

test('withLakebaseProject fills the env vars without mutating the original', async () => {
  const env = { A: '1' }
  const out = await withLakebaseProject(env, async () => ({ project: 'uid-9', branch: 'br-9' }))
  assert.equal(out.AI_PRISM_LAKEBASE_PROJECT_ID, 'uid-9')
  assert.equal(out.AI_PRISM_LAKEBASE_BRANCH_ID, 'br-9')
  assert.equal((env as Record<string, string>).AI_PRISM_LAKEBASE_PROJECT_ID, undefined)
  assert.equal(await withLakebaseProject(env, async () => ({ project: null, branch: null })), env)
})
