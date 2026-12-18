import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HUB_FILTERS, countByFilter, emptyKind, filterHubAgents, isCatalogDisabled, sourceNote } from './agentsHubLogic.ts'
import type { HubAgent } from './agentsHubLogic.ts'

const card = (key: string, over: Partial<HubAgent> = {}): HubAgent => ({
  key,
  name: key,
  description: '',
  source: 'studio',
  access: 'owner',
  state: 'ready',
  ...over,
})
const A = card('studio:1', { name: 'Weekly report', description: 'Summarises last week' })
const B = card('studio:2', { name: 'Contract checker', access: 'user', ownerLabel: 'ana@example.com' })
const C = card('studio:3', { name: 'Reviewer', access: 'editor' })
const U = card('unity:serving:fraud', { name: 'Fraud scorer', source: 'unity', access: 'user' })
const X = card('a2a:4', { name: 'Ação rápida', source: 'a2a', access: 'user' })
const ALL = [A, B, C, U, X]

test('the five filters, in the order the tab shows them', () => {
  assert.deepEqual([...HUB_FILTERS], ['all', 'mine', 'shared', 'unity', 'a2a'])
})

test('Todos keeps everything; Meus is what the caller owns; Compartilhados is what others shared with her', () => {
  assert.deepEqual(filterHubAgents(ALL, 'all', '').map((a) => a.key), ALL.map((a) => a.key))
  assert.deepEqual(filterHubAgents(ALL, 'mine', '').map((a) => a.key), ['studio:1'])
  assert.deepEqual(filterHubAgents(ALL, 'shared', '').map((a) => a.key), ['studio:2', 'studio:3'])
})

test('Unity Gateway and A2A filter by source', () => {
  assert.deepEqual(filterHubAgents(ALL, 'unity', '').map((a) => a.key), ['unity:serving:fraud'])
  assert.deepEqual(filterHubAgents(ALL, 'a2a', '').map((a) => a.key), ['a2a:4'])
})

test('search is accent and case insensitive over name and description, and composes with the filter', () => {
  assert.deepEqual(filterHubAgents(ALL, 'all', 'acao').map((a) => a.key), ['a2a:4'])
  assert.deepEqual(filterHubAgents(ALL, 'all', 'LAST WEEK').map((a) => a.key), ['studio:1'])
  assert.deepEqual(filterHubAgents(ALL, 'shared', 'report'), [])
})

test('counts per filter ignore the search', () => {
  assert.deepEqual(countByFilter(ALL), { all: 5, mine: 1, shared: 2, unity: 1, a2a: 1 })
  assert.deepEqual(countByFilter([]), { all: 0, mine: 0, shared: 0, unity: 0, a2a: 0 })
})

test('an empty list says why: nothing at all, nothing for this filter, nothing for this search, or a source that did not answer', () => {
  const ok = [{ source: 'studio' as const, ok: true }]
  assert.equal(emptyKind({ total: 0, shown: 0, filter: 'all', query: '', sources: ok }), 'none')
  assert.equal(emptyKind({ total: 3, shown: 0, filter: 'mine', query: '', sources: ok }), 'filter')
  assert.equal(emptyKind({ total: 3, shown: 0, filter: 'all', query: 'zzz', sources: ok }), 'search')
  assert.equal(emptyKind({ total: 3, shown: 2, filter: 'all', query: '', sources: ok }), null)
  // today only the Studio source answers: Unity and A2A are simply not there, which is a calm empty state, not an error
  assert.equal(emptyKind({ total: 1, shown: 0, filter: 'unity', query: '', sources: ok }), 'source')
  assert.equal(emptyKind({ total: 1, shown: 0, filter: 'a2a', query: '', sources: [{ source: 'a2a', ok: false, error: 'timeout' }] }), 'source_failed')
})

test('sourceNote reports a source that failed, for the filter in view', () => {
  const sources = [{ source: 'studio' as const, ok: true }, { source: 'unity' as const, ok: false, error: 'timeout' as const }]
  assert.equal(sourceNote(sources, 'unity'), 'timeout')
  assert.equal(sourceNote(sources, 'all'), 'timeout')
  assert.equal(sourceNote(sources, 'mine'), null)
  assert.equal(sourceNote(sources, 'a2a'), null)
  assert.equal(sourceNote([{ source: 'a2a', ok: false, error: 'unavailable' }], 'all'), 'unavailable')
})

test('the catalog off is the 404 agents_disabled the server answers', () => {
  assert.equal(isCatalogDisabled(new Error('agents_disabled')), true)
  assert.equal(isCatalogDisabled(new Error('HTTP 500')), false)
  assert.equal(isCatalogDisabled('agents_disabled'), false)
  assert.equal(isCatalogDisabled(null), false)
})
