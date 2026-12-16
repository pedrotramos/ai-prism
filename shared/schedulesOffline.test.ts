// Offline readiness per tool (sched-g-t4, design-schedules-jobs.md §15.19.1, §15.10 Q-r): which tools a scheduled turn may offer when the user is NOT in the app.
//   node --test shared/schedulesOffline.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { hasRecordedWebSearch, toTurnRef, offlineToolClass, offlineToolReason, splitOfflineTools, offlineDirective, offlineNotice, OFFLINE_GENIE_ONE_SERVICE, OFFLINE_WEB_SEARCH_SERVICE, usedToolIds, proposalOffline, runNoticeBlock } from './schedulesOffline.ts'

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
  assert.deepEqual(r.dropped.map((d) => [d.tool, d.reason]), [['external_mcp', 'gateway_mcp'], ['image_generation', 'files']])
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

test('the turn tool REFS a schedule records are strings (admission.ts FIXED_TOOL_REFS): they are classified by the same rules', () => {
  for (const ref of ['genie-one', 'web-search', 'artifact:deck', `mcp-external:${OFFLINE_WEB_SEARCH_SERVICE}`]) assert.equal(offlineToolClass(ref), 'offline_ok', ref)
  assert.equal(offlineToolClass('image-gen'), 'interactive_only')
  assert.equal(offlineToolReason('image-gen'), 'files')
  assert.equal(offlineToolClass('mcp-external:some_conn'), 'interactive_only')
  assert.equal(offlineToolClass('genie-one', 'denied'), 'interactive_only')
  assert.equal(offlineToolClass('web-search', 'denied'), 'interactive_only')
  assert.deepEqual(splitOfflineTools(['web-search', 'image-gen', 'artifact:deck'], 'unknown').dropped.map((d) => d.tool), ['image_generation'])
})

test('usedToolIds: the tools the question used, from the tool names of an assistant message, as the fixed ids the client knows (never a free name)', () => {
  assert.deepEqual(usedToolIds(['web_search', 'web_fetch', 'ask_genie_one', 'generate_image', 'genie__abc123', 'vs__idx', 'python', 'rm -rf', 'ask_genie_one']), ['web_search', 'genie_one', 'image_generation', 'genie_spaces', 'vector_search'])
  assert.deepEqual(usedToolIds([]), [])
  assert.deepEqual(usedToolIds(undefined as never), [])
})

test('proposalOffline: block.tools is what the question used and block.offline.interactiveOnly the subset a scheduled run cannot use; Genie One and web search are offline_ok (Q-r) unless the gateway is denied', () => {
  const used = ['web_search', 'genie_one', 'image_generation', 'genie_spaces']
  assert.deepEqual(proposalOffline(used, 'ok'), { tools: used, offline: { interactiveOnly: ['image_generation'] } })
  assert.deepEqual(proposalOffline(used, 'unknown').offline, { interactiveOnly: ['image_generation'] })
  assert.deepEqual(proposalOffline(used, 'denied').offline, { interactiveOnly: ['web_search', 'genie_one', 'image_generation'] })
  assert.deepEqual(proposalOffline([], 'ok'), { tools: [], offline: { interactiveOnly: [] } })
  assert.equal('genieSpaces' in proposalOffline(used, 'denied').offline, false, 'no ask_genie_spaces fallback: the flag is never set')
})

test('runNoticeBlock: { type: schedule-run-notice, tools } of the withheld tools, null when nothing was withheld', () => {
  assert.equal(runNoticeBlock([]), null)
  const dropped = splitOfflineTools([{ kind: 'genie-one' }, { kind: 'image-gen' }, { kind: 'mcp-external', connectionName: 'c' }], 'denied').dropped
  assert.deepEqual(runNoticeBlock(dropped), { type: 'schedule-run-notice', tools: ['genie_one', 'image_generation', 'external_mcp'] })
})

test('an agent ref is interactive_only (unproven): no agent run was shown to work under the offline grant; it is named in the notice as "agents"', () => {
  for (const ref of ['agent:k1', { kind: 'agent', key: 'k1' }]) {
    assert.equal(offlineToolClass(ref), 'interactive_only', JSON.stringify(ref))
    assert.equal(offlineToolReason(ref), 'unproven')
  }
  const dropped = splitOfflineTools(['agent:k1', { kind: 'agent', key: 'k2' }]).dropped
  assert.deepEqual(dropped, [{ tool: 'agents', reason: 'unproven' }])
  assert.match(offlineNotice(dropped, 'pt'), /agentes/)
  assert.match(offlineNotice(dropped, 'en'), /agents/)
})

test('toTurnRef: ONE mapping of the recorded string refs to the objects buildToolDefs reads; an artifact id stays as it is; an unknown string or a bad value is ignored', () => {
  assert.deepEqual(toTurnRef('genie-one'), { kind: 'genie-one' })
  assert.deepEqual(toTurnRef('mcp-external:svc_a'), { kind: 'mcp-external', connectionName: 'svc_a' })
  assert.deepEqual(toTurnRef({ kind: 'genie', spaceId: 's1' }), { kind: 'genie', spaceId: 's1' })
  assert.equal(toTurnRef('artifact:deck'), 'artifact:deck')
  // web search and image generation are not refs of buildToolDefs (the turn decides them): nothing to hand over
  for (const r of ['web-search', 'image-gen', 'not-a-tool', 'mcp-external:', '', 7, null, undefined, {}, { kind: 5 }]) assert.equal(toTurnRef(r as never), null, String(r))
})

test('hasRecordedWebSearch: a schedule gets native web search only when it recorded it (string or object form)', () => {
  assert.equal(hasRecordedWebSearch(['genie-one', 'web-search']), true)
  assert.equal(hasRecordedWebSearch([{ kind: 'web-search' }]), true)
  assert.equal(hasRecordedWebSearch(['genie-one', { kind: 'genie' }, 'image-gen']), false)
  assert.equal(hasRecordedWebSearch([{ kind: 'web-search', off: true }]), false, 'an explicit off is not a record')
  assert.equal(hasRecordedWebSearch(undefined as never), false)
})
