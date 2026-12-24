// agents-t4 (design-agents §6.2, T4): the Studio agent routes. Identity is mocked (x-test-email) and the store is the in-memory fake
// (server/domains/agents/routes/studioAgentsFake.ts), whose rank rules mirror the real one; the SQL itself is proven on a real Postgres in
// server/db/studioAgentsApi.pg.test.ts. Here the HTTP contract is pinned: 404 for strangers (the same body as a missing id), the 409s and
// 422s, the settings switches, the SSE run events, the run clock handed to the runner, the usage tags and the user-facing run codes.
//
//   node --test server/domains/agents/routes/studioAgents.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from '../../../routes/authed.ts'

import registerStudioAgentRoutes from './studioAgents.ts'
import { JSON_ROUTE_LIMITS } from '../../../middleware/security.ts'
import { EMPTY_GRAPH, EDITOR, GOOD_GRAPH, OWNER, STRANGER, USER, fakeStore } from './studioAgentsFake.ts'
import type { RunOpts, RunResult } from '../agentFlow/runner.ts'
import { setLogWriter } from '../../../log.ts'
import { runGraph as realRunGraph } from '../agentFlow/runner.ts'
import { makeModelDeps } from '../agentFlow/agentNode.ts'

const okResult = (over: Partial<RunResult> = {}): RunResult => ({
  status: 'succeeded',
  output: 'done',
  truncated: false,
  steps: [{ nodeId: 't', type: 'trigger_manual', status: 'ok', ms: 1, activeMs: 1, waitMs: 0 }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
  artifacts: [],
  limits: {} as RunResult['limits'],
  timing: { wallMs: 1, activeMs: 1, waitMs: 0, approvals: 0 },
  ...over,
})

type Harness = Awaited<ReturnType<typeof start>>
async function start(opts: { store?: ReturnType<typeof fakeStore>; runGraph?: (g: unknown, o: RunOpts) => Promise<RunResult>; validatePrincipal?: (kind: unknown, p: unknown) => Promise<string>; defaultModel?: (who?: unknown) => string | Promise<string>; modelDeps?: () => unknown } = {}) {
  const store = opts.store ?? fakeStore()
  const seen: { graph: unknown; opts: RunOpts }[] = []
  const tagged: { kind: string; agentId: number; runId: number }[] = []
  const app = express()
  app.use(express.json())
  registerStudioAgentRoutes(app, {
    auth: (req: Request, res: Response, next: NextFunction) => {
      const email = req.headers['x-test-email'] as string
      if (!email) return res.status(401).json({ error: 'no identity' })
      authed(req).email = email
      authed(req).token = `obo-of-${email}`
      next()
    },
    ensureReady: async () => {},
    store,
    validatePrincipal: opts.validatePrincipal ?? (async (_k: unknown, p: unknown) => String(p).trim().toLowerCase()),
    runGraph: async (graph: unknown, o: RunOpts) => {
      seen.push({ graph, opts: o })
      return (opts.runGraph ?? (async () => okResult()))(graph, o)
    },
    modelDeps: opts.modelDeps ?? (() => ({ llm: async () => ({ text: '', usage: { prompt_tokens: 0, completion_tokens: 0 } }), agent: async () => ({ text: '', usage: { prompt_tokens: 0, completion_tokens: 0 } }) })),
    defaultModel: opts.defaultModel ?? (() => 'test-model'),
    tagUsage: async (t: { kind: string; agentId: number; runId: number }, fn: () => Promise<unknown>) => {
      tagged.push(t)
      return fn()
    },
    priceUsage: () => 0.0123,
    toolPolicy: async () => ({}),
  } as never)
  const server = await new Promise<import('node:http').Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s))
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (who: string | null, method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { ...(who ? { 'x-test-email': who } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json: any = null
    try {
      json = JSON.parse(text)
    } catch {
      /* 204 or SSE */
    }
    return { status: res.status, json, text }
  }
  return { store, seen, tagged, call, base, close: () => new Promise<void>((r) => server.close(() => r())) }
}

/** An agent of OWNER with GOOD_GRAPH published as version 1; USER is a run-only member and EDITOR an editor. */
async function seeded(h: Harness) {
  const created = await h.call(OWNER, 'POST', '/api/studio-agents', { name: 'Weekly report', description: 'd' })
  assert.equal(created.status, 201, created.text)
  const id = created.json.id as number
  const row = h.store.agents.get(id)!
  row.members.push({ kind: 'user', principal: USER, role: 'user' }, { kind: 'user', principal: EDITOR, role: 'editor' })
  const put = await h.call(OWNER, 'PUT', `/api/studio-agents/${id}/graph`, { graph: GOOD_GRAPH, baseVersion: 0 })
  assert.equal(put.status, 200, put.text)
  assert.equal(put.json.version, 1, 'the first save is v1')
  const pub = await h.call(OWNER, 'POST', `/api/studio-agents/${id}/publish`, { version: put.json.version })
  assert.equal(pub.status, 200, pub.text)
  return id
}

/** The `data:` events of an SSE body, in order. */
const events = (text: string): any[] => text.split('\n\n').map((b) => b.split('\n').find((l) => l.startsWith('data: '))).filter((l): l is string => !!l).map((l) => JSON.parse(l.slice(6)))

test('node-catalog, validate and the open routes need an identity; everything else is behind auth', async () => {
  const h = await start()
  try {
    assert.equal((await h.call(null, 'GET', '/api/studio-agents/node-catalog')).status, 401)
    const cat = await h.call(OWNER, 'GET', '/api/studio-agents/node-catalog')
    assert.equal(cat.status, 200)
    assert.deepEqual(Object.keys(cat.json).sort(), ['categories', 'nodes', 'pickers', 'settings', 'version'])
    assert.ok(cat.json.nodes.llm && cat.json.nodes.agent && cat.json.nodes.approval)
    const good = await h.call(OWNER, 'POST', '/api/studio-agents/validate', { graph: GOOD_GRAPH })
    assert.deepEqual(good.json, { ok: true, errors: [] })
    const bad = await h.call(OWNER, 'POST', '/api/studio-agents/validate', { graph: { nodes: [{ id: 'o', type: 'output_reply', config: { template: 'x' } }], edges: [] } })
    assert.equal(bad.status, 200)
    assert.equal(bad.json.ok, false)
    assert.ok(bad.json.errors.some((e: { code: string }) => e.code === 'trigger_missing'))
    assert.equal((await h.call(OWNER, 'POST', '/api/studio-agents/validate', { graph: 7 })).json.ok, false)
  } finally {
    await h.close()
  }
})

test('create validates the name, answers 201 {id}, and the 26th agent of an owner is 409 agents_limit', async () => {
  const h = await start()
  try {
    for (const name of ['', '   ', 'x'.repeat(81), 7]) assert.equal((await h.call(OWNER, 'POST', '/api/studio-agents', { name })).json?.code, 'invalid_name', String(name))
    assert.equal((await h.call(OWNER, 'POST', '/api/studio-agents', { name: 'ok', description: 'x'.repeat(501) })).json.code, 'invalid_description')
    for (let i = 0; i < 25; i++) assert.equal((await h.call(OWNER, 'POST', '/api/studio-agents', { name: `a${i}` })).status, 201)
    const over = await h.call(OWNER, 'POST', '/api/studio-agents', { name: 'one more' })
    assert.equal(over.status, 409)
    assert.equal(over.json.code, 'agents_limit')
    assert.equal((await h.call(STRANGER, 'POST', '/api/studio-agents', { name: 'mine' })).status, 201, 'the limit is per owner')
  } finally {
    await h.close()
  }
})

test('the list splits mine from shared, as cards with the caller access; a stranger sees nothing and an owner label never leaks to the owner view', async () => {
  const h = await start()
  try {
    const id = await seeded(h)
    const mine = (await h.call(OWNER, 'GET', '/api/studio-agents')).json
    assert.deepEqual(mine.mine.map((c: any) => [c.key, c.access, c.source, c.subtype, c.publishedVersion]), [[`studio:${id}`, 'owner', 'studio', 'studio', 1]])
    assert.equal(mine.shared.length, 0)
    const user = (await h.call(USER, 'GET', '/api/studio-agents')).json
    assert.equal(user.mine.length, 0)
    assert.equal(user.shared[0].access, 'user')
    assert.equal(user.shared[0].ownerLabel, OWNER)
    assert.equal(user.shared[0].toolName, `agent_s_${id}`)
    assert.equal((await h.call(EDITOR, 'GET', '/api/studio-agents')).json.shared[0].access, 'editor')
    assert.deepEqual((await h.call(STRANGER, 'GET', '/api/studio-agents')).json, { mine: [], shared: [] })
  } finally {
    await h.close()
  }
})

test('a stranger gets the SAME 404 not_found on every :id route as for an id that does not exist (never a 403 that leaks existence)', async () => {
  const h = await start()
  try {
    const id = await seeded(h)
    const table: [string, string, unknown?][] = [
      ['GET', ''],
      ['PATCH', '', { name: 'x', revision: 1 }],
      ['DELETE', ''],
      ['PUT', '/graph', { graph: GOOD_GRAPH, baseVersion: 1 }],
      ['GET', '/versions'],
      ['GET', '/versions/1'],
      ['POST', '/publish', { version: 1 }],
      ['POST', '/duplicate'],
      ['POST', '/run', { input: 'hi' }],
      ['PUT', '/members', { members: [] }],
      ['POST', '/broad-share-requests', { version: 1, scope: 'workspace' }],
      ['GET', '/broad-share-requests'],
      ['DELETE', '/broad-share-requests/1'],
      ['GET', '/runs'],
    ]
    for (const [m, suffix, body] of table) {
      const real = await h.call(STRANGER, m, `/api/studio-agents/${id}${suffix}`, body)
      const missing = await h.call(STRANGER, m, `/api/studio-agents/99999${suffix}`, body)
      assert.equal(real.status, 404, `${m} ${suffix}: ${real.text}`)
      assert.deepEqual(real.json, missing.json, `${m} ${suffix}: same body for a stranger and a missing id`)
      assert.equal(real.json.code, 'not_found')
    }
    assert.ok(h.store.agents.has(id), 'nothing was deleted')
  } finally {
    await h.close()
  }
})

test('ranks: a run-only user reads and writes nothing of the definition (404); an editor edits but is 403 not_owner on owner-only routes', async () => {
  const h = await start()
  try {
    const id = await seeded(h)
    for (const [m, s, b] of [['GET', ''], ['PATCH', '', { name: 'x', revision: 3 }], ['PUT', '/graph', { graph: GOOD_GRAPH, baseVersion: 3 }], ['POST', '/publish', { version: 3 }]] as [string, string, unknown?][]) {
      assert.equal((await h.call(USER, m, `/api/studio-agents/${id}${s}`, b)).status, 404, `user ${m} ${s}`)
    }
    const detail = await h.call(EDITOR, 'GET', `/api/studio-agents/${id}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.json.members, undefined, 'members are for the owner only')
    assert.equal(detail.json.publishedVersion, 1)
    for (const [m, s, b] of [['DELETE', ''], ['PUT', '/members', { members: [] }], ['POST', '/broad-share-requests', { version: 1, scope: 'workspace' }], ['GET', '/broad-share-requests'], ['DELETE', '/broad-share-requests/1']] as [string, string, unknown?][]) {
      const r = await h.call(EDITOR, m, `/api/studio-agents/${id}${s}`, b)
      assert.equal(r.status, 403, `editor ${m} ${s}`)
      assert.equal(r.json.code, 'not_owner')
    }
    const own = await h.call(OWNER, 'GET', `/api/studio-agents/${id}`)
    assert.equal(own.json.members.length, 2)
    assert.equal((await h.call(OWNER, 'DELETE', `/api/studio-agents/${id}`)).status, 204)
  } finally {
    await h.close()
  }
})

test('PATCH is compare-and-set on the revision (409 conflict); every PUT graph is the next immutable version by compare-and-set on baseVersion (409 version_conflict), an invalid graph is refused (422)', async () => {
  const h = await start()
  try {
    const { json } = await h.call(OWNER, 'POST', '/api/studio-agents', { name: 'a' })
    const id = json.id
    const ok = await h.call(OWNER, 'PATCH', `/api/studio-agents/${id}`, { name: 'renamed', revision: 1 })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.name, 'renamed')
    assert.equal(ok.json.revision, 2)
    const stale = await h.call(OWNER, 'PATCH', `/api/studio-agents/${id}`, { name: 'again', revision: 1 })
    assert.equal(stale.status, 409)
    assert.equal(stale.json.code, 'conflict')
    assert.equal((await h.call(OWNER, 'PATCH', `/api/studio-agents/${id}`, { name: 'again' })).json.code, 'invalid_revision')
    const put = (graph: unknown, baseVersion: unknown) => h.call(OWNER, 'PUT', `/api/studio-agents/${id}/graph`, { graph, baseVersion })
    const bad = await put({ nodes: [{ id: 'x', type: 'nope' }], edges: [] }, 0)
    assert.equal(bad.status, 422)
    assert.equal(bad.json.code, 'invalid_graph')
    assert.ok(bad.json.errors.length > 0)
    assert.equal(h.store.agents.get(id)!.versions.length, 0, 'an invalid graph stores nothing')
    for (const b of [undefined, -1, 1.5, 'one']) assert.equal((await put(GOOD_GRAPH, b)).json.code, 'invalid_base_version', String(b))
    const v1 = await put(GOOD_GRAPH, 0)
    assert.equal(v1.status, 200)
    assert.equal(v1.json.version, 1)
    assert.match(v1.json.hash, /^[0-9a-f]{64}$/)
    assert.equal(h.store.agents.get(id)!.agent.publishedVersion, null, 'a save does not publish')
    const again = await put(GOOD_GRAPH, 0)
    assert.equal(again.status, 409)
    assert.equal(again.json.code, 'version_conflict')
    // a draft in progress may be incomplete: an empty graph is a legal save (v2), but it cannot be published
    const v2 = await put(EMPTY_GRAPH, 1)
    assert.equal(v2.status, 200)
    assert.equal(v2.json.version, 2)
    assert.equal((await put(GOOD_GRAPH, 1)).json.code, 'version_conflict', 'the base is the latest saved version')
    const pub = await h.call(OWNER, 'POST', `/api/studio-agents/${id}/publish`, { version: 2 })
    assert.equal(pub.status, 422)
    assert.equal(pub.json.code, 'invalid_graph')
    const detail = await h.call(OWNER, 'GET', `/api/studio-agents/${id}`)
    assert.equal(detail.json.latestVersion, 2)
    assert.deepEqual(detail.json.draftGraph, EMPTY_GRAPH)
  } finally {
    await h.close()
  }
})

test('save then save gives v1 then v2; an editor saves too; publish pins an EXISTING version (an older one, or a missing one is 404) and never makes one', async () => {
  const h = await start()
  try {
    const id = await seeded(h) // v1 saved and published
    const put = (who: string, graph: unknown, baseVersion: number) => h.call(who, 'PUT', `/api/studio-agents/${id}/graph`, { graph, baseVersion })
    const g2 = { ...GOOD_GRAPH, nodes: GOOD_GRAPH.nodes.map((n: any) => (n.type === 'output_reply' ? { ...n, config: { template: 'two' } } : n)) }
    const v2 = await put(EDITOR, g2, 1)
    assert.deepEqual([v2.status, v2.json.version], [200, 2])
    assert.equal(h.store.agents.get(id)!.agent.publishedVersion, 1, 'saving v2 leaves v1 published')
    assert.equal((await put(OWNER, g2, 1)).json.code, 'version_conflict', 'the owner still holds v1: stale')
    const same = await put(OWNER, g2, 2)
    assert.equal(same.json.version, 2, 'saving what the latest version already is makes no new version')
    assert.equal(h.store.agents.get(id)!.versions.length, 2)
    const list = await h.call(EDITOR, 'GET', `/api/studio-agents/${id}/versions`)
    assert.deepEqual(list.json.versions.map((v: { version: number }) => v.version), [1, 2])
    assert.equal(list.json.publishedVersion, 1)
    const pub = await h.call(OWNER, 'POST', `/api/studio-agents/${id}/publish`, { version: 2 })
    assert.deepEqual([pub.status, pub.json.publishedVersion], [200, 2])
    const back = await h.call(OWNER, 'POST', `/api/studio-agents/${id}/publish`, { version: 1 })
    assert.deepEqual([back.status, back.json.publishedVersion], [200, 1], 'an older version can be pinned again')
    assert.equal(h.store.agents.get(id)!.versions.length, 2, 'publish made no version')
    assert.equal((await h.call(OWNER, 'POST', `/api/studio-agents/${id}/publish`, { version: 9 })).status, 404)
    assert.equal((await h.call(OWNER, 'POST', `/api/studio-agents/${id}/publish`, { version: 0 })).json.code, 'invalid_version')
    const one = await h.call(EDITOR, 'GET', `/api/studio-agents/${id}/versions/2`)
    assert.deepEqual(one.json.graph, g2)
    assert.equal((await h.call(EDITOR, 'GET', `/api/studio-agents/${id}/versions/9`)).status, 404)
    assert.equal((await h.call(EDITOR, 'GET', `/api/studio-agents/${id}/versions/zero`)).json.code, 'invalid_version')
    // the owner and the editor run ANY saved version, the latest one included, without publishing it; a run-only user may not pick
    const run = (who: string, body: unknown) => h.call(who, 'POST', `/api/studio-agents/${id}/run`, body)
    assert.equal((await run(EDITOR, { input: 'x', version: 2 })).status, 200)
    assert.equal((await run(USER, { input: 'x', version: 2 })).json.code, 'version_not_allowed')
  } finally {
    await h.close()
  }
})

test('duplicate copies what the caller may read into a private agent of hers (a run-only user gets the published version)', async () => {
  const h = await start()
  try {
    const id = await seeded(h)
    const dup = await h.call(USER, 'POST', `/api/studio-agents/${id}/duplicate`)
    assert.equal(dup.status, 201)
    const copy = h.store.agents.get(dup.json.id)!
    assert.equal(copy.agent.ownerEmail, USER)
    assert.deepEqual(copy.agent.draftGraph, GOOD_GRAPH)
    assert.equal(copy.members.length, 0, 'the copy is private to the caller')
    assert.equal((await h.call(OWNER, 'GET', `/api/studio-agents/${dup.json.id}`)).status, 404)
  } finally {
    await h.close()
  }
})

test('members: replaced as a whole, each principal validated with the OWNER token path, the owner is never a member, at most 200', async () => {
  const verdicts: Record<string, string> = { 'new@example.com': 'new@example.com', 'nope@example.com': 'invalid', 'slow@example.com': 'unverified' }
  const h = await start({ validatePrincipal: async (_k, p) => verdicts[String(p)] ?? 'invalid' })
  try {
    const id = await seeded(h)
    const put = (members: unknown) => h.call(OWNER, 'PUT', `/api/studio-agents/${id}/members`, { members })
    const ok = await put([{ kind: 'user', principal: 'new@example.com', role: 'editor' }])
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.json.members, [{ kind: 'user', principal: 'new@example.com', role: 'editor' }])
    assert.deepEqual(h.store.agents.get(id)!.members, ok.json.members, 'the list was replaced, not merged')
    assert.equal((await put([{ kind: 'user', principal: 'nope@example.com', role: 'user' }])).json.code, 'invalid_member')
    assert.equal((await put([{ kind: 'user', principal: 'slow@example.com', role: 'user' }])).status, 503)
    assert.equal((await put([{ kind: 'user', principal: OWNER, role: 'user' }])).json.code, 'invalid_member', 'the owner is not a member of her own agent')
    assert.equal((await put([{ kind: 'team', principal: 'new@example.com', role: 'user' }])).json.code, 'invalid_member')
    assert.equal((await put([{ kind: 'user', principal: 'new@example.com', role: 'admin' }])).json.code, 'invalid_role')
    assert.equal((await put('x')).json.code, 'invalid_members')
    const many = Array.from({ length: 201 }, (_, i) => ({ kind: 'user', principal: `u${i}@example.com`, role: 'user' }))
    assert.equal((await put(many)).json.code, 'too_many_members')
    assert.equal(h.store.agents.get(id)!.members.length, 1, 'every refusal left the list as it was')
  } finally {
    await h.close()
  }
})

test('members: a 400 names each refused row (index, kind, principal, code); the top-level code stays; a 503 names the rows it could not check; nothing is stored', async () => {
  const verdicts: Record<string, string> = { 'ok@example.com': 'ok@example.com', 'nope@example.com': 'invalid', 'slow@example.com': 'unverified', [OWNER]: OWNER } // the owner resolves like anyone: the route refuses her
  const h = await start({ validatePrincipal: async (_k, p) => verdicts[String(p)] ?? 'invalid' })
  try {
    const id = await seeded(h)
    const before = JSON.stringify(h.store.agents.get(id)!.members)
    const put = (members: unknown) => h.call(OWNER, 'PUT', `/api/studio-agents/${id}/members`, { members })
    const u = (principal: string, role = 'user') => ({ kind: 'user', principal, role })
    // two refused rows among good ones: both are named, by their place in the submitted list and by the principal as sent
    const bad = await put([u('ok@example.com'), u('nope@example.com'), { kind: 'group', principal: 'Ghost Team', role: 'editor' }, u(OWNER)])
    assert.equal(bad.status, 400)
    assert.equal(bad.json.code, 'invalid_member', 'backward compatible: the top-level code is unchanged')
    assert.equal(bad.json.error, 'invalid_member')
    assert.deepEqual(bad.json.errors, [
      { index: 1, kind: 'user', principal: 'nope@example.com', code: 'invalid_member' },
      { index: 2, kind: 'group', principal: 'Ghost Team', code: 'invalid_member' },
      { index: 3, kind: 'user', principal: OWNER, code: 'owner' },
    ])
    // a malformed entry is named too (the principal only when it is a string); a bad role as well
    const shape = await put([u('ok@example.com'), { kind: 'team', principal: 'x', role: 'user' }, { kind: 'user', principal: 7, role: 'user' }])
    assert.equal(shape.status, 400)
    assert.equal(shape.json.code, 'invalid_member')
    assert.deepEqual(shape.json.errors, [{ index: 1, kind: 'team', principal: 'x', code: 'invalid_member' }, { index: 2, kind: 'user', code: 'invalid_member' }])
    const role = await put([u('ok@example.com', 'admin')])
    assert.equal(role.json.code, 'invalid_role')
    assert.deepEqual(role.json.errors, [{ index: 0, kind: 'user', principal: 'ok@example.com', code: 'invalid_role' }])
    // a refused row wins over an unverifiable one: that is what the owner can act on
    const mixed = await put([u('slow@example.com'), u('nope@example.com')])
    assert.equal(mixed.status, 400)
    assert.deepEqual(mixed.json.errors, [{ index: 1, kind: 'user', principal: 'nope@example.com', code: 'invalid_member' }])
    // only unverifiable rows: 503, still fail closed, and the rows are named
    const slow = await put([u('ok@example.com'), u('slow@example.com')])
    assert.equal(slow.status, 503)
    assert.equal(slow.json.code, 'scim_unavailable')
    assert.deepEqual(slow.json.errors, [{ index: 1, kind: 'user', principal: 'slow@example.com', code: 'scim_unavailable' }])
    // a very long principal is echoed capped, never whole
    const long = await put([u('n'.repeat(5000))])
    assert.equal(long.status, 400)
    assert.ok(long.json.errors[0].principal.length <= 256)
    // success keeps its shape: { members } and no errors key
    const ok = await put([u('ok@example.com', 'editor')])
    assert.equal(ok.status, 200)
    assert.deepEqual(Object.keys(ok.json), ['members'])
    assert.notEqual(JSON.stringify(h.store.agents.get(id)!.members), before)
    // every refusal left the stored list as it was
    h.store.agents.get(id)!.members = JSON.parse(before)
    await put([u('nope@example.com')])
    assert.equal(JSON.stringify(h.store.agents.get(id)!.members), before)
  } finally {
    await h.close()
  }
})

test('broad share requests: owner only; 409 pending_exists; withdraw; an approved one cannot be withdrawn here; off by the setting (404 agents_disabled)', async () => {
  const h = await start()
  try {
    const id = await seeded(h)
    const base = `/api/studio-agents/${id}/broad-share-requests`
    assert.equal((await h.call(OWNER, 'POST', base, { version: 1, scope: 'galaxy' })).json.code, 'invalid_scope')
    assert.equal((await h.call(OWNER, 'POST', base, { version: 'one', scope: 'workspace' })).json.code, 'invalid_version')
    assert.equal((await h.call(OWNER, 'POST', base, { version: 7, scope: 'workspace' })).json.code, 'version_not_found')
    const first = await h.call(OWNER, 'POST', base, { version: 1, scope: 'workspace', note: 'please' })
    assert.equal(first.status, 201)
    assert.equal(typeof first.json.requestId, 'number')
    const dup = await h.call(OWNER, 'POST', base, { version: 1, scope: 'account' })
    assert.equal(dup.status, 409)
    assert.equal(dup.json.code, 'pending_exists')
    const hist = await h.call(OWNER, 'GET', base)
    assert.equal(hist.json.requests[0].status, 'pending')
    assert.equal((await h.call(OWNER, 'DELETE', `${base}/${first.json.requestId}`)).status, 204)
    assert.equal((await h.call(OWNER, 'DELETE', `${base}/${first.json.requestId}`)).json.code, 'not_pending')
    assert.equal((await h.call(OWNER, 'DELETE', `${base}/999`)).status, 404)
    h.store.cfg.broadShare = false
    const off = await h.call(OWNER, 'POST', base, { version: 1, scope: 'workspace' })
    assert.equal(off.status, 404)
    assert.equal(off.json.code, 'agents_disabled')
    assert.equal((await h.call(OWNER, 'GET', `/api/studio-agents/${id}`)).status, 200, 'only the broad share is off')
  } finally {
    await h.close()
  }
})

test('the studio switch off answers 404 agents_disabled on every studio route (no query beyond the setting)', async () => {
  const store = fakeStore({ studio: false })
  const h = await start({ store })
  try {
    for (const [m, p, b] of [['GET', '/api/studio-agents'], ['POST', '/api/studio-agents', { name: 'a' }], ['GET', '/api/studio-agents/1'], ['GET', '/api/studio-agents/node-catalog'], ['POST', '/api/studio-agents/validate', { graph: GOOD_GRAPH }], ['POST', '/api/studio-agents/1/run', { input: 'x' }], ['GET', '/api/studio-agent-runs/1']] as [string, string, unknown?][]) {
      const r = await h.call(OWNER, m, p, b)
      assert.equal(r.status, 404, `${m} ${p}`)
      assert.equal(r.json.code, 'agents_disabled')
    }
    assert.deepEqual([...new Set(store.calls)], ['settings'], 'only the setting was read')
  } finally {
    await h.close()
  }
})

test('a run streams run.start, step.start, step.end, token and run.end; the run row has codes and timings only and the usage is tagged', async () => {
  const h = await start({
    runGraph: async (_g, o) => {
      o.onEvent?.({ type: 'step.start', nodeId: 't' })
      o.onEvent?.({ type: 'step.end', nodeId: 't', ms: 1, activeMs: 1, waitMs: 0, status: 'ok' })
      return okResult({ output: 'the answer', timing: { wallMs: 7, activeMs: 5, waitMs: 2, approvals: 1 } })
    },
  })
  try {
    const id = await seeded(h)
    const r = await h.call(USER, 'POST', `/api/studio-agents/${id}/run`, { input: 'hello' })
    assert.equal(r.status, 200)
    const ev = events(r.text)
    assert.deepEqual(ev.map((e) => e.type), ['run.start', 'step.start', 'step.end', 'token', 'run.end'])
    assert.equal(typeof ev[0].runId, 'number')
    assert.deepEqual(ev[1], { type: 'step.start', nodeId: 't' })
    assert.deepEqual(ev[2], { type: 'step.end', nodeId: 't', ms: 1, activeMs: 1, waitMs: 0, status: 'ok' })
    assert.equal(ev[3].text, 'the answer')
    assert.deepEqual({ status: ev[4].status, output: ev[4].output, costUsd: ev[4].costUsd }, { status: 'succeeded', output: 'the answer', costUsd: 0.0123 })
    assert.deepEqual(ev[4].timing, { wallMs: 7, activeMs: 5, waitMs: 2, approvals: 1 })
    // the runner got the INVOKER's identity, the manual trigger, a monotonic clock and the wall budget from the settings
    const { opts, graph } = h.seen[0]!
    assert.deepEqual(graph, GOOD_GRAPH)
    assert.equal(opts.trigger, 'manual')
    assert.equal(opts.input, 'hello')
    assert.equal(opts.ctx.email, USER)
    assert.equal(opts.ctx.token, `obo-of-${USER}`)
    assert.equal(opts.wallBudgetMs, 570_000)
    const t0 = opts.deps.now()
    assert.ok(t0 < 1e11, 'performance.now() (monotonic), not Date.now()')
    assert.ok(opts.deps.now() >= t0)
    // the row: the runner's own, status and timings, no payload
    const row = h.store.runs.get(ev[0].runId)!
    assert.equal(row.runnerEmail, USER)
    assert.equal(row.status, 'succeeded')
    assert.deepEqual(row.steps, [{ node: 't', status: 'ok', ms: 1, activeMs: 1, waitMs: 0 }], 'the per-step active and wait time are stored with the step')
    assert.deepEqual(h.tagged, [{ kind: 'studio_agent', agentId: id, runId: ev[0].runId }])
    // runs are the runner's alone
    assert.equal((await h.call(USER, 'GET', `/api/studio-agent-runs/${ev[0].runId}`)).json.status, 'succeeded')
    for (const who of [OWNER, STRANGER]) assert.equal((await h.call(who, 'GET', `/api/studio-agent-runs/${ev[0].runId}`)).status, 404, `${who} is not the runner`)
    assert.equal((await h.call(USER, 'GET', `/api/studio-agents/${id}/runs`)).json.runs.length, 1)
    assert.equal((await h.call(OWNER, 'GET', `/api/studio-agents/${id}/runs`)).json.runs.length, 0, 'the owner does not see the user runs')
  } finally {
    await h.close()
  }
})

test('run: the version comes from the rank (a run-only user runs the published one and may not pick), the input is validated, an unpublished agent is 409', async () => {
  const h = await start()
  try {
    const id = await seeded(h)
    const run = (who: string, body: unknown) => h.call(who, 'POST', `/api/studio-agents/${id}/run`, body)
    assert.equal((await run(USER, { input: 'x', version: 1 })).json.code, 'version_not_allowed')
    assert.equal((await run(OWNER, { input: 'x', version: 1 })).status, 200)
    assert.equal((await run(OWNER, { input: 'x', version: 5 })).json.code, 'version_not_found')
    for (const input of [undefined, 7, 'x'.repeat(20_001)]) assert.equal((await run(OWNER, { input })).json.code, 'invalid_input')
    const fresh = (await h.call(OWNER, 'POST', '/api/studio-agents', { name: 'draft only' })).json.id
    h.store.agents.get(fresh)!.members.push({ kind: 'user', principal: USER, role: 'user' })
    const nopub = await h.call(USER, 'POST', `/api/studio-agents/${fresh}/run`, { input: 'x' })
    assert.equal(nopub.status, 409)
    assert.equal(nopub.json.code, 'not_published')
    // the owner can run a draft by saving a graph and naming no version only once it is published; a bad frozen graph is refused before the stream
    h.store.agents.get(id)!.versions[0]!.graph = { nodes: [], edges: [] }
    const broken = await run(OWNER, { input: 'x' })
    assert.equal(broken.status, 422)
    assert.equal(broken.json.code, 'invalid_graph')
  } finally {
    await h.close()
  }
})

test('run end codes: approval_timeout, approval_cap and run_deadline reach the client with a message in the caller language (pt, en, es)', async () => {
  const h = await start({ runGraph: async () => okResult({ status: 'failed', output: '', errorCode: 'approval_timeout' }) })
  try {
    const id = await seeded(h)
    const msgs: Record<string, string> = {}
    for (const code of ['approval_timeout', 'approval_cap', 'run_deadline']) {
      for (const lang of ['pt', 'en', 'es']) {
        const hh = await start({ store: h.store, runGraph: async () => okResult({ status: 'failed', output: '', errorCode: code }) })
        try {
          const r = await hh.call(OWNER, 'POST', `/api/studio-agents/${id}/run`, { input: 'x', lang })
          const end = events(r.text).at(-1)
          assert.equal(end.type, 'run.end')
          assert.equal(end.status, 'failed')
          assert.equal(end.errorCode, code)
          assert.ok(end.message.length > 10, `${code}/${lang}`)
          msgs[`${code}/${lang}`] = end.message
          const row = [...hh.store.runs.values()].at(-1)!
          assert.equal(row.status, 'failed')
          assert.equal(row.errorCode, code)
        } finally {
          await hh.close()
        }
      }
    }
    for (const code of ['approval_timeout', 'approval_cap', 'run_deadline']) assert.equal(new Set([msgs[`${code}/pt`], msgs[`${code}/en`], msgs[`${code}/es`]]).size, 3, `${code}: three languages, three texts`)
  } finally {
    await h.close()
  }
})

test('a rejected approval ends the run as failed/rejected; the runner failing unexpectedly ends it as failed/internal_error with no thrown text sent', async () => {
  const rej = await start({ runGraph: async () => okResult({ status: 'rejected', output: '', errorCode: 'rejected' }) })
  try {
    const id = await seeded(rej)
    const end = events((await rej.call(OWNER, 'POST', `/api/studio-agents/${id}/run`, { input: 'x' })).text).at(-1)
    assert.equal(end.status, 'failed')
    assert.equal(end.errorCode, 'rejected')
  } finally {
    await rej.close()
  }
  const boom = await start({ runGraph: async () => { throw new Error('secret connection string') } })
  try {
    const id = await seeded(boom)
    const r = await boom.call(OWNER, 'POST', `/api/studio-agents/${id}/run`, { input: 'x' })
    assert.ok(!r.text.includes('secret connection string'))
    const end = events(r.text).at(-1)
    assert.deepEqual([end.status, end.errorCode], ['failed', 'internal_error'])
  } finally {
    await boom.close()
  }
})

test('approval over HTTP: awaiting_approval is streamed, only the runner answers it (404 for anyone else), a bad decision is 400, none pending is 409', async () => {
  let release: () => void = () => {}
  const hold = new Promise<void>((r) => (release = r))
  const h = await start({
    runGraph: async (_g, o) => {
      const sends = [{ nodeId: 'a', kind: 'web-search', target: null, sends: true as const, payload: { q: 1 } }]
      o.onEvent?.({ type: 'awaiting_approval', stepId: 'ap', sends, waitLeftMs: 300_000 })
      const decision = await o.deps.requestApproval({ stepId: 'ap', sends })
      await hold // the run stays live until the test has asked again
      return okResult({ output: `decided ${decision}` })
    },
  })
  try {
    const id = await seeded(h)
    const pending = fetch(`${h.base}/api/studio-agents/${id}/run`, { method: 'POST', headers: { 'x-test-email': USER, 'content-type': 'application/json' }, body: JSON.stringify({ input: 'go' }) })
    // wait for the run row
    for (let i = 0; i < 200 && !h.store.runs.size; i++) await new Promise((r) => setTimeout(r, 5))
    const runId = [...h.store.runs.keys()][0]!
    await new Promise((r) => setTimeout(r, 30))
    const path = `/api/studio-agent-runs/${runId}/approval`
    assert.equal((await h.call(OWNER, 'POST', path, { decision: 'approve' })).status, 404, 'the agent owner is not the runner')
    assert.equal((await h.call(STRANGER, 'POST', path, { decision: 'approve' })).status, 404)
    assert.equal((await h.call(USER, 'POST', path, { decision: 'maybe' })).json.code, 'invalid_decision')
    const yes = await h.call(USER, 'POST', path, { decision: 'approve' })
    assert.equal(yes.status, 200)
    assert.equal((await h.call(USER, 'POST', path, { decision: 'approve' })).json.code, 'no_pending_approval')
    release()
    const body = await (await pending).text()
    const ev = events(body)
    const aw = ev.find((e) => e.type === 'awaiting_approval')
    assert.equal(aw.stepId, 'ap')
    assert.equal(aw.sends[0].payload.q, 1, 'the approver sees the exact payload')
    assert.equal(ev.at(-1).output, 'decided approve')
    assert.equal((await h.call(USER, 'POST', path, { decision: 'approve' })).status, 404, 'a finished run answers like a missing one')
  } finally {
    await h.close()
  }
})

test('cancel: the runner stops her run (the runner signal is aborted, run.end cancelled); anyone else gets 404', async () => {
  let aborted = false
  const h = await start({
    runGraph: (_g, o) =>
      new Promise((resolve) => {
        o.signal!.addEventListener('abort', () => {
          aborted = true
          resolve(okResult({ status: 'cancelled', output: '' }))
        })
      }),
  })
  try {
    const id = await seeded(h)
    const pending = fetch(`${h.base}/api/studio-agents/${id}/run`, { method: 'POST', headers: { 'x-test-email': USER, 'content-type': 'application/json' }, body: JSON.stringify({ input: 'go' }) })
    for (let i = 0; i < 200 && !h.store.runs.size; i++) await new Promise((r) => setTimeout(r, 5))
    const runId = [...h.store.runs.keys()][0]!
    await new Promise((r) => setTimeout(r, 30))
    assert.equal((await h.call(OWNER, 'POST', `/api/studio-agent-runs/${runId}/cancel`, {})).status, 404)
    assert.equal(aborted, false)
    assert.equal((await h.call(USER, 'POST', `/api/studio-agent-runs/${runId}/cancel`, {})).status, 200)
    const ev = events(await (await pending).text())
    assert.equal(ev.at(-1).status, 'cancelled')
    assert.equal(h.store.runs.get(runId)!.status, 'cancelled')
  } finally {
    await h.close()
  }
})

test('a client that leaves cancels its run; a user cannot hold more than 3 runs at once (429 too_many_runs)', async () => {
  const signals: AbortSignal[] = []
  const h = await start({
    runGraph: (_g, o) =>
      new Promise((resolve) => {
        signals.push(o.signal!)
        o.signal!.addEventListener('abort', () => resolve(okResult({ status: 'cancelled', output: '' })))
      }),
  })
  try {
    const id = await seeded(h)
    const ctrls = [0, 1, 2].map(() => new AbortController())
    const ps = ctrls.map((c) => fetch(`${h.base}/api/studio-agents/${id}/run`, { method: 'POST', headers: { 'x-test-email': USER, 'content-type': 'application/json' }, body: JSON.stringify({ input: 'go' }), signal: c.signal }).catch(() => null))
    for (let i = 0; i < 200 && signals.length < 3; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(signals.length, 3)
    const fourth = await h.call(USER, 'POST', `/api/studio-agents/${id}/run`, { input: 'go' })
    assert.equal(fourth.status, 429)
    assert.equal(fourth.json.code, 'too_many_runs')
    ctrls[0]!.abort()
    for (let i = 0; i < 200 && !signals[0]!.aborted; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(signals[0]!.aborted, true, 'the dropped connection aborted the runner signal')
    ctrls.slice(1).forEach((c) => c.abort())
    await Promise.all(ps)
  } finally {
    await h.close()
  }
})

test('every write route of the studio has a class in JSON_ROUTE_LIMITS', () => {
  const want = [
    'POST /api/studio-agents',
    'POST /api/studio-agents/validate',
    'PATCH /api/studio-agents/:id',
    'DELETE /api/studio-agents/:id',
    'PUT /api/studio-agents/:id/graph',
    'POST /api/studio-agents/:id/publish',
    'POST /api/studio-agents/:id/duplicate',
    'POST /api/studio-agents/:id/run',
    'POST /api/studio-agent-runs/:runId/approval',
    'POST /api/studio-agent-runs/:runId/cancel',
    'PUT /api/studio-agents/:id/members',
    'POST /api/studio-agents/:id/broad-share-requests',
    'DELETE /api/studio-agents/:id/broad-share-requests/:rid',
    'POST /api/admin/agent-share-requests/:id/approve',
    'POST /api/admin/agent-share-requests/:id/reject',
    'POST /api/admin/agent-share-requests/:id/revoke',
    'POST /api/notifications/:id/read',
  ]
  const have = new Set(JSON_ROUTE_LIMITS.map((r) => `${r.method} ${r.path}`))
  for (const w of want) assert.ok(have.has(w), `${w} has no body-limit class`)
  // a graph is at most 60 nodes and 200 edges of small configs: the default class is enough, a bigger one would be a mistake
  for (const r of JSON_ROUTE_LIMITS.filter((x) => want.includes(`${x.method} ${x.path}`))) assert.equal(r.class, 'default', r.path)
})

test('a run-only member can read only the version she is allowed to run', async () => {
  const h = await start()
  try {
    const id = await seeded(h)
    const list = await h.call(USER, 'GET', `/api/studio-agents/${id}/versions`)
    assert.equal(list.status, 200)
    assert.deepEqual(list.json.versions.map((v: { version: number }) => v.version), [1])
    const version = await h.call(USER, 'GET', `/api/studio-agents/${id}/versions/1`)
    assert.equal(version.status, 200)
    assert.deepEqual(version.json.graph, GOOD_GRAPH)
  } finally {
    await h.close()
  }
})

test('turning broad shares off disables history and withdrawal as well as request creation', async () => {
  const h = await start()
  try {
    const id = await seeded(h)
    const path = `/api/studio-agents/${id}/broad-share-requests`
    const created = await h.call(OWNER, 'POST', path, { version: 1, scope: 'workspace' })
    assert.equal(created.status, 201)
    h.store.cfg.broadShare = false
    for (const [method, route] of [['GET', path], ['DELETE', `${path}/${created.json.requestId}`]] as const) {
      const response = await h.call(OWNER, method, route)
      assert.equal(response.status, 404, `${method} ${route}`)
      assert.equal(response.json.code, 'agents_disabled')
    }
  } finally {
    await h.close()
  }
})

test('four simultaneous starts cannot pass the three-run cap', { timeout: 10_000 }, async () => {
  let startArrivals = 0
  let runnerArrivals = 0
  let releaseStarts!: () => void
  let releaseRunners!: () => void
  let fourthStart!: () => void
  let fourthRunner!: () => void
  const startsReleased = new Promise<void>((resolve) => { releaseStarts = resolve })
  const runnersReleased = new Promise<void>((resolve) => { releaseRunners = resolve })
  const fourStarts = new Promise<void>((resolve) => { fourthStart = resolve })
  const fourRunners = new Promise<void>((resolve) => { fourthRunner = resolve })
  const h = await start({ runGraph: async () => {
    if (++runnerArrivals === 4) fourthRunner()
    await runnersReleased
    return okResult()
  } })
  const originalStart = h.store.startRun.bind(h.store)
  h.store.startRun = async (who, input) => {
    const id = await originalStart(who, input)
    if (++startArrivals === 4) fourthStart()
    await startsReleased
    return id
  }
  try {
    const id = await seeded(h)
    const requests = Array.from({ length: 4 }, () => h.call(USER, 'POST', `/api/studio-agents/${id}/run`, { input: 'go' }))
    const fourthResponse = requests[3]!
    const failSafe = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3000))
    const observed = await Promise.race([fourStarts.then(() => 'four-starts' as const), fourthResponse.then(() => 'fourth-response' as const), failSafe])
    assert.notEqual(observed, 'timeout', 'requests either reach the reservation barrier or the capped request returns')
    releaseStarts()
    if (observed === 'four-starts') await fourRunners
    releaseRunners()
    const results = await Promise.all(requests)
    assert.equal(results.filter((result) => result.status === 200).length, 3)
    assert.equal(results.filter((result) => result.status === 429 && result.json.code === 'too_many_runs').length, 1)
  } finally {
    releaseStarts()
    releaseRunners()
    await h.close()
  }
})

// "Executar" of the simplest agent (trigger -> model call -> reply) with the model endpoint faked at the loop: the user sees WHY
// the model step failed, in the step event and in the run, and nothing of the upstream body.
const LLM_GRAPH = {
  nodes: [
    { id: 'trigger_manual_1', type: 'trigger_manual', config: {} },
    { id: 'llm_1', type: 'llm', config: { prompt: 'Diga oi' } },
    { id: 'output_reply_1', type: 'output_reply', config: { template: '{{llm_1}}' } },
  ],
  edges: [{ source: 'trigger_manual_1', target: 'llm_1' }, { source: 'llm_1', target: 'output_reply_1' }],
}
const loopFailing = (err: Error) => ({ buildToolDefs: async () => ({ tools: [], resolvers: new Map() }), runModelToolLoop: async () => ({ answer: '', usage: { prompt_tokens: 0, completion_tokens: 0 }, error: err, cancelled: false }) })

for (const [label, err, code] of [
  ['a model the workspace does not serve', new Error('Endpoint databricks-claude-sonnet-5-5 returned 404: {"error_code":"RESOURCE_DOES_NOT_EXIST","detail":"https://secret.example dapi0123"}'), 'model_not_found'],
  ['a model the caller may not query', new Error('Endpoint databricks-claude-sonnet-5-5 returned 403: PERMISSION_DENIED dapi0123'), 'model_permission_denied'],
] as const) {
  test(`run of trigger -> model -> reply with ${label}: the step and the run say why (${code}), never the upstream body`, async () => {
    const h = await start({ runGraph: (g, o) => realRunGraph(g as never, o), modelDeps: () => makeModelDeps('m', loopFailing(err) as never) })
    try {
      const created = await h.call(OWNER, 'POST', '/api/studio-agents', { name: 'teste' })
      const id = created.json.id as number
      const put = await h.call(OWNER, 'PUT', `/api/studio-agents/${id}/graph`, { graph: LLM_GRAPH, baseVersion: 0 })
      await h.call(OWNER, 'POST', `/api/studio-agents/${id}/publish`, { version: put.json.version })
      const response = await h.call(OWNER, 'POST', `/api/studio-agents/${id}/run`, { input: 'Oi', lang: 'pt' })
      const sent = events(response.text)
      const step = sent.find((e) => e.type === 'step.end' && e.nodeId === 'llm_1')
      const end = sent.find((e) => e.type === 'run.end')
      assert.equal(step.status, 'error')
      assert.equal(step.errorCode, code)
      assert.ok(step.message && !/node_failed|Algo deu errado/.test(step.message), step.message)
      assert.equal(end.errorCode, code)
      assert.equal(end.message, step.message)
      assert.doesNotMatch(response.text, /secret\.example|dapi0123|RESOURCE_DOES_NOT_EXIST|PERMISSION_DENIED/)
      assert.equal([...h.store.runs.values()][0]!.errorCode, code)
    } finally {
      await h.close()
    }
  })
}

test('the model of a node with no model is resolved for the caller (identity passed to the lookup)', async () => {
  const seenWho: unknown[] = []
  const h = await start({ defaultModel: (who) => (seenWho.push(who), 'm') })
  try {
    const id = await seeded(h)
    await h.call(USER, 'POST', `/api/studio-agents/${id}/run`, { input: 'go' })
    assert.deepEqual(seenWho.map((w) => (w as { email?: string })?.email), [USER])
  } finally {
    await h.close()
  }
})

test('a default-model lookup failure finalizes the run and releases its active slot', async () => {
  const h = await start({ defaultModel: async () => { throw new Error('model lookup failed') } })
  try {
    const id = await seeded(h)
    const response = await h.call(USER, 'POST', `/api/studio-agents/${id}/run`, { input: 'go' })
    const sent = events(response.text)
    assert.deepEqual(
      { runEndFailed: sent.some((event) => event.type === 'run.end' && event.status === 'failed'), storedStatuses: [...h.store.runs.values()].map((run) => run.status) },
      { runEndFailed: true, storedStatuses: ['failed'] },
    )
  } finally {
    await h.close()
  }
})

test('DELETE broad-share-requests/:rid withdraws a pending request and unshares an approved one; rejected, withdrawn and revoked stay 409 not_pending', async () => {
  const h = await start()
  try {
    const id = await seeded(h)
    const base = `/api/studio-agents/${id}/broad-share-requests`
    const rows = h.store.agents.get(id)!.broad
    const file = async () => (await h.call(OWNER, 'POST', base, { version: 1, scope: 'workspace' })).json.requestId as number
    // approved (an admin did that): the owner ends it herself
    const a = await file()
    rows.find((r) => r.id === a)!.status = 'approved'
    assert.equal((await h.call(OWNER, 'DELETE', `${base}/${a}`)).status, 204)
    assert.equal(rows.find((r) => r.id === a)!.status, 'withdrawn')
    assert.equal((await h.call(OWNER, 'DELETE', `${base}/${a}`)).json.code, 'not_pending', 'a second unshare is final')
    // every other terminal state is refused
    for (const status of ['rejected', 'revoked'] as const) {
      const r = await file()
      rows.find((x) => x.id === r)!.status = status
      const res = await h.call(OWNER, 'DELETE', `${base}/${r}`)
      assert.equal(res.status, 409, status)
      assert.equal(res.json.code, 'not_pending', status)
      assert.equal(rows.find((x) => x.id === r)!.status, status)
    }
    // not the owner: the one 404
    const b = await file()
    rows.find((x) => x.id === b)!.status = 'approved'
    assert.equal((await h.call(STRANGER, 'DELETE', `${base}/${b}`)).status, 404)
    assert.equal((await h.call(EDITOR, 'DELETE', `${base}/${b}`)).status, 403, 'an editor: the existing owner gate')
    assert.equal((await h.call(USER, 'DELETE', `${base}/${b}`)).status, 404, 'a run-only user')
    assert.equal(rows.find((x) => x.id === b)!.status, 'approved')
  } finally {
    await h.close()
  }
})

test('the Studio routes log a code or a class and ids, never the text of an exception', async () => {
  const lines: string[] = []
  const prev = setLogWriter((line) => lines.push(line))
  const CANARY = 'T4B-CANARY-host-db.internal.example:5432'
  const h = await start({ runGraph: async () => { throw new Error(`connect ECONNREFUSED ${CANARY}`) } })
  try {
    const id = await seeded(h)
    // 1) a store failure inside a route
    const real = h.store.get
    h.store.get = async () => { throw Object.assign(new Error(`relation x failed at ${CANARY}`), { code: 'ECONNREFUSED' }) }
    assert.equal((await h.call(OWNER, 'GET', `/api/studio-agents/${id}`)).status, 500)
    h.store.get = real
    // 2) the runner throws
    assert.equal((await h.call(USER, 'POST', `/api/studio-agents/${id}/run`, { input: 'x' })).status, 200)
    // 3) the run row cannot be finished
    h.store.finishRun = async () => { throw new Error(`write failed ${CANARY}`) }
    await h.call(USER, 'POST', `/api/studio-agents/${id}/run`, { input: 'x' })
    const warns = lines.map((l) => JSON.parse(l)).filter((l) => l.level === 'warn' && /studio agents/.test(l.msg))
    assert.ok(warns.length >= 3, `three warnings expected, got ${warns.length}`)
    for (const w of warns) assert.ok(!String(w.msg).includes('CANARY') && !/connect ECONNREFUSED|internal\.example/.test(w.msg), `raw text in: ${w.msg}`)
    assert.ok(warns.some((w) => /err=ECONNREFUSED/.test(w.msg)), 'a code of the allowlist is kept')
    assert.ok(warns.some((w) => /err=Error/.test(w.msg)), 'the class is kept')
    assert.ok(warns.every((w) => /(agent|run)=\d+/.test(w.msg)), 'the ids are in the message text')
  } finally {
    setLogWriter(prev)
    await h.close()
  }
})

test('error tags do not trust attacker-controlled Error.name or Error.code', async () => {
  const lines: string[] = []
  const prev = setLogWriter((line) => lines.push(line))
  const nameCanary = 'UNTRUSTED_NAME_CANARY'
  const codeCanary = 'UNTRUSTED_CODE_CANARY'
  const h = await start()
  try {
    const id = await seeded(h)
    h.store.get = async () => { throw Object.assign(new Error('safe message'), { name: nameCanary }) }
    await h.call(OWNER, 'GET', `/api/studio-agents/${id}`)
    h.store.get = async () => { throw Object.assign(new Error('safe message'), { code: codeCanary }) }
    await h.call(OWNER, 'GET', `/api/studio-agents/${id}`)
    const warnings = lines.map((line) => JSON.parse(line)).filter((line) => line.level === 'warn' && /studio agents/.test(line.msg))
    assert.ok(!warnings.some((warning) => warning.msg.includes(nameCanary)), 'the supplied Error.name is not logged')
    assert.ok(!warnings.some((warning) => warning.msg.includes(codeCanary)), 'the supplied Error.code is not trusted as a system code')
  } finally {
    setLogWriter(prev)
    await h.close()
  }
})
