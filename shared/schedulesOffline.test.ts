// Offline readiness per tool (sched-g-t4, design-schedules-jobs.md §15.19.1, §15.10 Q-r): which tools a scheduled turn may offer when the user is NOT in the app.
//   node --test shared/schedulesOffline.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { offlineToolClass, offlineToolReason, splitOfflineTools, offlineDirective, offlineNotice, OFFLINE_GENIE_ONE_SERVICE, OFFLINE_WEB_SEARCH_SERVICE } from './schedulesOffline.ts'

test('Q-r: Genie One and web search (the gateway MCP services T0 proved with the offline token) are offline_ok; Genie spaces, Vector Search, UC functions and artifacts too', () => {
  for (const ref of [{ kind: 'genie-one' }, { kind: 'web-search' }, { kind: 'genie', spaceId: 's1' }, { kind: 'vector-search', indexName: 'a.b.c' }, { kind: 'uc', catalog: 'a', schema: 'b', name: 'f' }, 'artifact:document']) {
    assert.equal(offlineToolClass(ref), 'offline_ok', JSON.stringify(ref))
    assert.equal(offlineToolReason(ref), null)
  }
  for (const connectionName of [OFFLINE_GENIE_ONE_SERVICE, OFFLINE_WEB_SEARCH_SERVICE]) assert.equal(offlineToolClass({ kind: 'mcp-external', connectionName }), 'offline_ok', connectionName)
})

test('a gateway MCP service that was not proven offline is interactive_only (gateway_mcp); anything that needs Files is interactive_only (files); an unknown kind is withheld, never attempted', () => {
  assert.equal(offlineToolClass({ kind: 'mcp-external', connectionName: 'some_conn' }), 'interactive_only')
  assert.equal(offlineToolReason({ kind: 'mcp-external', connectionName: 'some_conn' }), 'gateway_mcp')
  for (const kind of ['image-gen', 'uc-skill']) {
    assert.equal(offlineToolClass({ kind }), 'interactive_only', kind)
    assert.equal(offlineToolReason({ kind }), 'files', kind)
  }
  assert.equal(offlineToolClass({ kind: 'something-new' }), 'interactive_only')
  assert.equal(offlineToolClass(null), 'interactive_only')
})

test('the self-check says the gateway is denied: Genie One, web search and every MCP service are withheld (gateway_mcp); the others stay', () => {
  for (const ref of [{ kind: 'genie-one' }, { kind: 'web-search' }, { kind: 'mcp-external', connectionName: OFFLINE_WEB_SEARCH_SERVICE }]) {
    assert.equal(offlineToolClass(ref, 'denied'), 'interactive_only', JSON.stringify(ref))
    assert.equal(offlineToolReason(ref, 'denied'), 'gateway_mcp')
  }
  assert.equal(offlineToolClass({ kind: 'genie', spaceId: 's' }, 'denied'), 'offline_ok')
  assert.equal(offlineToolClass({ kind: 'genie-one' }, 'unknown'), 'offline_ok', 'unknown is the proven default (Q-r)')
})

test('splitOfflineTools keeps the offline_ok refs in order, names what was dropped and why, and never mutates its input', () => {
  const refs = [{ kind: 'genie', spaceId: 's1' }, { kind: 'mcp-external', connectionName: 'c1' }, 'artifact:document', { kind: 'image-gen' }]
  const copy = JSON.parse(JSON.stringify(refs))
  const r = splitOfflineTools(refs)
  assert.deepEqual(r.kept, [refs[0], refs[2]])
  assert.deepEqual(r.dropped.map((d) => [d.tool, d.reason]), [['external_mcp', 'gateway_mcp'], ['image', 'files']])
  assert.deepEqual(refs, copy)
  assert.deepEqual(splitOfflineTools([]).dropped, [])
  assert.deepEqual(splitOfflineTools(undefined as never).kept, [])
})

test('the directive and the run-chat notice: empty when nothing is missing; otherwise name each missing tool in pt, en and es, and never say job, workspace, token or OAuth', () => {
  assert.equal(offlineDirective([], 'pt'), '')
  assert.equal(offlineNotice([], 'en'), '')
  const dropped = splitOfflineTools([{ kind: 'genie-one' }, { kind: 'web-search' }, { kind: 'image-gen' }], 'denied').dropped
  for (const lang of ['pt', 'en', 'es'] as const) {
    for (const text of [offlineDirective(dropped, lang), offlineNotice(dropped, lang)]) {
      assert.ok(text.length > 20, lang)
      assert.doesNotMatch(text, /\b(job|notebook|workflow|workspace|token|oauth)\b/i, lang)
    }
  }
  assert.match(offlineNotice(dropped, 'pt'), /Genie One/)
  assert.match(offlineNotice(dropped, 'pt'), /busca na web/)
  assert.match(offlineNotice(dropped, 'pt'), /geração de imagem/)
  assert.match(offlineNotice(dropped, 'en'), /web search/)
  assert.match(offlineNotice(dropped, 'es'), /búsqueda en la web/)
  assert.notEqual(offlineNotice(dropped, 'pt'), offlineNotice(dropped, 'en'))
  assert.match(offlineDirective(dropped, 'en'), /not available/i)
})
