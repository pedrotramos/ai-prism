import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseRoute, routeHash } from './routes.ts'
import type { Route } from './routes.ts'

test('an empty hash, #/ and #/chat open a new chat', () => {
  for (const h of ['', '#', '#/', '#/chat', '#/chat/', 'chat']) {
    assert.deepEqual(parseRoute(h), { view: 'chat', sessionId: null }, h)
  }
})

test('#/chat/:id opens that conversation, the id as a string', () => {
  assert.deepEqual(parseRoute('#/chat/25'), { view: 'chat', sessionId: '25' })
  assert.deepEqual(parseRoute('#chat/25/'), { view: 'chat', sessionId: '25' })
})

test('an encoded id is decoded, and a malformed escape is kept as typed', () => {
  assert.deepEqual(parseRoute('#/chat/a%20b'), { view: 'chat', sessionId: 'a b' })
  assert.deepEqual(parseRoute('#/chat/%E0%A4%A'), { view: 'chat', sessionId: '%E0%A4%A' })
})

test('#/history, #/costs and #/projects[/:id] are recognised', () => {
  assert.deepEqual(parseRoute('#/history'), { view: 'history' })
  assert.deepEqual(parseRoute('#/history/'), { view: 'history' })
  assert.deepEqual(parseRoute('#/costs'), { view: 'costs' })
  assert.deepEqual(parseRoute('#/projects'), { view: 'projects', projectId: null })
  assert.deepEqual(parseRoute('#/projects/7'), { view: 'projects', projectId: '7' })
})

test('#/artifacts is recognised and built back (the Artifacts tab)', () => {
  assert.deepEqual(parseRoute('#/artifacts'), { view: 'artifacts' })
  assert.deepEqual(parseRoute('#/artifacts/'), { view: 'artifacts' })
  assert.deepEqual(parseRoute('#/artifacts?kind=deck'), { view: 'artifacts' })
  assert.equal(routeHash({ view: 'artifacts' }), '#/artifacts')
  assert.deepEqual(parseRoute('#/artifacts/7'), { view: 'chat', sessionId: null })
})

test('#/agents is recognised and built back', () => {
  assert.deepEqual(parseRoute('#/agents'), { view: 'agents' })
  assert.deepEqual(parseRoute('#/agents/'), { view: 'agents' })
  assert.deepEqual(parseRoute('#/agents?x=1'), { view: 'agents' })
  assert.equal(routeHash({ view: 'agents' }), '#/agents')
  assert.deepEqual(parseRoute('#/agents/7'), { view: 'chat', sessionId: null })
})

test('#/schedules is the legacy scheduled-agents page; #/agents/new is the Studio entry placeholder', () => {
  assert.deepEqual(parseRoute('#/schedules'), { view: 'schedules' })
  assert.deepEqual(parseRoute('#/schedules/'), { view: 'schedules' })
  assert.deepEqual(parseRoute('#/schedules?x=1'), { view: 'schedules' })
  assert.equal(routeHash({ view: 'schedules' }), '#/schedules')
  assert.deepEqual(parseRoute('#/schedules/7'), { view: 'chat', sessionId: null })
  assert.deepEqual(parseRoute('#/agents/new'), { view: 'agentNew' })
  assert.equal(routeHash({ view: 'agentNew' }), '#/agents/new')
  // any other id under #/agents still falls back to a new chat
  assert.deepEqual(parseRoute('#/agents/new/x'), { view: 'chat', sessionId: null })
})

test('a query string after the route is ignored', () => {
  assert.deepEqual(parseRoute('#/chat/25?x=1'), { view: 'chat', sessionId: '25' })
  assert.deepEqual(parseRoute('#/history?q=deck'), { view: 'history' })
})

test('an unknown route falls back to a new chat instead of a blank page', () => {
  assert.deepEqual(parseRoute('#/settings/models'), { view: 'chat', sessionId: null })
  assert.deepEqual(parseRoute('#/chat/25/extra'), { view: 'chat', sessionId: null })
})

test('routeHash builds the hash parseRoute reads back', () => {
  const cases: [Route, string][] = [
    [{ view: 'chat', sessionId: null }, '#/chat'],
    [{ view: 'chat', sessionId: '25' }, '#/chat/25'],
    [{ view: 'chat', sessionId: 'a b' }, '#/chat/a%20b'],
    [{ view: 'history' }, '#/history'],
    [{ view: 'costs' }, '#/costs'],
    [{ view: 'artifacts' }, '#/artifacts'],
    [{ view: 'projects', projectId: null }, '#/projects'],
    [{ view: 'projects', projectId: '7' }, '#/projects/7'],
  ]
  for (const [route, hash] of cases) {
    assert.equal(routeHash(route), hash)
    assert.deepEqual(parseRoute(hash), route)
  }
})

test('#/s/:token is the received share, and builds back', () => {
  assert.deepEqual(parseRoute('#/s/abcDEF_-123'), { view: 'share', token: 'abcDEF_-123' })
  assert.equal(routeHash({ view: 'share', token: 'abcDEF_-123' }), '#/s/abcDEF_-123')
  assert.deepEqual(parseRoute('#/s'), { view: 'chat', sessionId: null })
})

test('#/observability[/:tab] is recognised, the tab kept as typed (the page decides what it means)', () => {
  assert.deepEqual(parseRoute('#/observability'), { view: 'observability', tab: null })
  assert.deepEqual(parseRoute('#/observability/'), { view: 'observability', tab: null })
  assert.deepEqual(parseRoute('#/observability/audit'), { view: 'observability', tab: 'audit' })
  assert.deepEqual(parseRoute('#/observability/schedules'), { view: 'observability', tab: 'schedules' })
  assert.deepEqual(parseRoute('#/observability/audit?action=share.'), { view: 'observability', tab: 'audit' })
  assert.deepEqual(parseRoute('#/observability/audit/extra'), { view: 'chat', sessionId: null })
})

test('routeHash builds the observability hash parseRoute reads back', () => {
  const routes: Route[] = [{ view: 'observability', tab: null }, { view: 'observability', tab: 'audit' }]
  assert.equal(routeHash(routes[0]), '#/observability')
  assert.equal(routeHash(routes[1]), '#/observability/audit')
  for (const r of routes) assert.deepEqual(parseRoute(routeHash(r)), r)
})

test('#/agents/studio/:id is the Agent Studio of one agent, built back; a non-numeric id or a longer path is a new chat', () => {
  assert.deepEqual(parseRoute('#/agents/studio/12'), { view: 'agentStudio', id: '12' })
  assert.deepEqual(parseRoute('#/agents/studio/12/'), { view: 'agentStudio', id: '12' })
  assert.equal(routeHash({ view: 'agentStudio', id: '12' }), '#/agents/studio/12')
  assert.deepEqual(parseRoute('#/agents/studio/abc'), { view: 'chat', sessionId: null })
  assert.deepEqual(parseRoute('#/agents/studio'), { view: 'chat', sessionId: null })
  assert.deepEqual(parseRoute('#/agents/studio/12/x'), { view: 'chat', sessionId: null })
  assert.deepEqual(parseRoute('#/agents/new'), { view: 'agentNew' })
})

test('#/schedules is "Meus agendamentos"; the W4-4 scheduled agents page moved to #/agents/schedules (sched-t5)', () => {
  assert.deepEqual(parseRoute('#/schedules'), { view: 'schedules' })
  assert.equal(routeHash({ view: 'schedules' }), '#/schedules')
  assert.deepEqual(parseRoute('#/agents/schedules'), { view: 'agentSchedules' })
  assert.equal(routeHash({ view: 'agentSchedules' }), '#/agents/schedules')
  assert.deepEqual(parseRoute('#/agents/schedules/9'), { view: 'chat', sessionId: null })
})

test('scheduled-agent docs direct users to #/agents/schedules after the route move', () => {
  for (const path of [
    '../../../docs/agents.md',
    '../../../docs/adr/0021-agent-studio-versioned-graphs-shared-by-role.md',
    '../../../docs/es/agents.md',
    '../../../docs/pt-BR/agents.md',
  ]) {
    const contents = readFileSync(new URL(path, import.meta.url), 'utf8')
    assert.ok(contents.includes('`#/agents/schedules`'), `${path} still sends scheduled-agent readers to #/schedules`)
    assert.doesNotMatch(contents, /(?:scheduled agents|agentes programados|agentes agendados)[^`]*`#\/schedules`/i, `${path} still sends scheduled-agent readers to #/schedules`)
  }
})
