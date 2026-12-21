import test from 'node:test'
import assert from 'node:assert/strict'
import { applyToggle, dropDangling, groupChatsForSidebar, hasSidebarPins, isPinned, pinsOf, pinnedFirst, ref } from './pins.ts'
import type { Pin } from '../../../shared/contracts/pins.ts'

const pin = (kind: Pin['kind'], r: string, at: string): Pin => ({ kind, ref: r, pinnedAt: at })

test('isPinned / pinsOf: per kind, most recently pinned first', () => {
  const pins = [pin('chat', '1', '2026-01-01T00:00:00Z'), pin('chat', '2', '2026-01-03T00:00:00Z'), pin('project', '2', '2026-01-02T00:00:00Z')]
  assert.equal(isPinned(pins, 'chat', 1), true)
  assert.equal(isPinned(pins, 'chat', '3'), false)
  assert.equal(isPinned(pins, 'agent', '1'), false)
  assert.deepEqual(pinsOf(pins, 'chat').map((p) => p.ref), ['2', '1'])
})

test('pinnedFirst keeps the order inside each half and puts pinned items on top, newest pin first', () => {
  const pins = [pin('project', 'b', '2026-01-01T00:00:00Z'), pin('project', 'c', '2026-01-02T00:00:00Z')]
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]
  assert.deepEqual(pinnedFirst(items, 'project', (x) => x.id, pins).map((x) => x.id), ['c', 'b', 'a', 'd'])
  assert.deepEqual(pinnedFirst(items, 'project', (x) => x.id, []).map((x) => x.id), ['a', 'b', 'c', 'd'])
})

test('applyToggle pins and unpins without mutating, and is idempotent per direction', () => {
  const base: Pin[] = [pin('chat', '1', '2026-01-01T00:00:00Z')]
  const on = applyToggle(base, 'chat', '2', true, '2026-02-01T00:00:00Z')
  assert.deepEqual(on.map((p) => p.ref), ['1', '2'])
  assert.equal(base.length, 1)
  assert.equal(applyToggle(on, 'chat', '2', true, '2026-03-01T00:00:00Z').length, 2)
  assert.deepEqual(applyToggle(on, 'chat', '1', false, 'x').map((p) => p.ref), ['2'])
  assert.equal(applyToggle(base, 'chat', '9', false, 'x').length, 1)
})

test('dropDangling keeps only pins whose target the viewer still has (agents and artifacts come from their own lists)', () => {
  const pins = [pin('chat', '1', 'a'), pin('chat', '2', 'a'), pin('project', '7', 'a'), pin('agent', 'studio:1', 'a'), pin('artifact', 'deck:4', 'a')]
  const live = { chat: new Set(['1']), project: new Set<string>(), agent: new Set(['studio:1']) }
  assert.deepEqual(dropDangling(pins, live).map((p) => `${p.kind}:${p.ref}`), ['chat:1', 'agent:studio:1', 'artifact:deck:4'])
  // a kind with no known list (artifacts load page by page) is left alone
})

test('the sidebar groups: pinned chats and projects leave their own groups, and the group exists only with a live pin', () => {
  const sessions = [{ id: 1, project_id: null }, { id: 2, project_id: 9 }, { id: 3, project_id: null }]
  const projects = [{ id: 9 }, { id: 8 }]
  const pins = [pin('chat', '2', '2026-01-02T00:00:00Z'), pin('chat', '3', '2026-01-01T00:00:00Z'), pin('project', '8', '2026-01-03T00:00:00Z'), pin('chat', '404', '2026-01-04T00:00:00Z')]
  const g = groupChatsForSidebar(sessions, projects, pins)
  assert.deepEqual(g.pinnedChats.map((s) => s.id), [2, 3])
  assert.deepEqual(g.pinnedProjects.map((p) => p.id), [8])
  assert.deepEqual(g.rest.map((s) => s.id), [1], 'a pinned chat is not shown twice')
  assert.equal(hasSidebarPins(g), true)
  const none = groupChatsForSidebar(sessions, projects, [pin('agent', 'studio:1', 'a'), pin('artifact', 'deck:1', 'a'), pin('chat', '404', 'a')])
  assert.equal(hasSidebarPins(none), false, 'agents, artifacts and dangling pins never open the group')
  assert.deepEqual(none.rest.map((s) => s.id), [1, 2, 3])
})

test('ref() stringifies ids and artifact refs carry the kind', () => {
  assert.equal(ref('chat', 5), '5')
  assert.equal(ref('artifact', 'deck:4'), 'deck:4')
})
