// Pure rules behind the chat message UI (Message.jsx and message/*.jsx).
// Expected values are written by hand from the acceptance criteria of W1-8.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  coerceAttachmentItems,
  coerceAttachments,
  splitTrailingNotice,
  toolCallView,
  showThinkingRow,
  showActionToolbar,
  extractSql,
  stripSqlFence,
  stepKind,
  artifactType,
  groupSegments,
  stepsSummary,
  toolKindCounts,
  formatSeconds,
} from './logic.ts'

// --- attachments (ux#3: an object in the list must never reach JSX as a child)

test('attachments: a JSON list of names is returned as is', () => {
  assert.deepEqual(coerceAttachments('["a.pdf","b.xlsx"]'), ['a.pdf', 'b.xlsx'])
})

test('attachments: objects become their name, and nulls are dropped', () => {
  const raw = JSON.stringify([{ name: 'q3.xlsx', size: 12 }, null, 'notes.txt', { filename: 'x.csv' }, { size: 3 }, 42])
  assert.deepEqual(coerceAttachments(raw), ['q3.xlsx', 'notes.txt', 'x.csv', '42'])
})

test('attachments: an already-parsed array is accepted too', () => {
  assert.deepEqual(coerceAttachments([{ title: 'Deck' }, 'a']), ['Deck', 'a'])
})

test('attachments: malformed JSON, a non-list or nothing gives an empty list', () => {
  assert.deepEqual(coerceAttachments('{not json'), [])
  assert.deepEqual(coerceAttachments('{"name":"a"}'), [])
  assert.deepEqual(coerceAttachments(null), [])
  assert.deepEqual(coerceAttachments(''), [])
})

// --- trailing notices written by the server (truncation, stopped early, error)

test('notice: a trailing ⚠️ paragraph is split off as an error notice', () => {
  const r = splitTrailingNotice('The answer.\n\n⚠️ The reply hit the output limit.')
  assert.deepEqual(r, { body: 'The answer.', notice: { kind: 'error', text: 'The reply hit the output limit.' } })
})

test('notice: a trailing ℹ️ paragraph is a stopped-early notice', () => {
  const r = splitTrailingNotice('Partial data.\n\nℹ️ I reached the time limit for queries in this turn.')
  assert.deepEqual(r, { body: 'Partial data.', notice: { kind: 'stopped', text: 'I reached the time limit for queries in this turn.' } })
})

test('notice: a notice that is the whole message leaves an empty body', () => {
  assert.deepEqual(splitTrailingNotice('⚠️ AI Gateway returned 503'), {
    body: '',
    notice: { kind: 'error', text: 'AI Gateway returned 503' },
  })
})

test('notice: an emoji in the middle of the answer is not a notice', () => {
  const text = '⚠️ Careful with this step.\n\nThen run the job.'
  assert.deepEqual(splitTrailingNotice(text), { body: text, notice: null })
})

test('notice: only the last paragraph counts, even after an earlier ⚠️ paragraph', () => {
  const r = splitTrailingNotice('⚠️ Careful.\n\nThe answer.\n\nℹ️ Stopped on the round limit.\n')
  assert.deepEqual(r, { body: '⚠️ Careful.\n\nThe answer.', notice: { kind: 'stopped', text: 'Stopped on the round limit.' } })
})

test('notice: the bare symbol without the emoji selector counts too', () => {
  assert.deepEqual(splitTrailingNotice('Body.\n\n\u26a0 Gateway timeout').notice, { kind: 'error', text: 'Gateway timeout' })
})

test('notice: no text, no notice', () => {
  assert.deepEqual(splitTrailingNotice(''), { body: '', notice: null })
  assert.deepEqual(splitTrailingNotice(undefined), { body: '', notice: null })
})

// --- tool-call chip state (running → done with duration, failed with reason)

test('tool chip: running shows the live elapsed seconds', () => {
  assert.deepEqual(toolCallView({ status: 'running', elapsedMs: 4200 }), { state: 'running', seconds: '4s', reason: null })
  assert.deepEqual(toolCallView({ status: 'running' }), { state: 'running', seconds: null, reason: null })
})

test('tool chip: a running call with a client start time counts from it, not from the server ping', () => {
  // the last server ping said 7 s, but the clock has moved on to 12 s since the call started
  const tc = { status: 'running', startedAt: 1_000, elapsedMs: 7000 }
  assert.equal(toolCallView(tc, 13_000).seconds, '12s')
  assert.equal(toolCallView(tc, 13_999).seconds, '12s')
  assert.equal(toolCallView(tc, 14_000).seconds, '13s')
  assert.equal(toolCallView({ status: 'running', startedAt: 5_000 }, 4_000).seconds, '0s', 'never negative')
})

test('tool chip: a finished call freezes at its final duration whatever the clock says', () => {
  assert.equal(toolCallView({ status: 'ok', startedAt: 1_000, durationMs: 2500 }, 99_000).seconds, '2.5s')
  assert.equal(toolCallView({ status: 'error', startedAt: 1_000, durationMs: 800, result: 'x' }, 99_000).seconds, '0.8s')
})

test('tool chip: done shows the duration with one decimal', () => {
  assert.deepEqual(toolCallView({ status: 'ok', durationMs: 612 }), { state: 'done', seconds: '0.6s', reason: null })
  assert.deepEqual(toolCallView({ status: 'ok' }), { state: 'done', seconds: null, reason: null })
})

test('tool chip: failed carries the first line of the result as the reason', () => {
  const v = toolCallView({ status: 'error', durationMs: 1500, result: 'PERMISSION_DENIED: no USE CATALOG on main\nstack…' })
  assert.deepEqual(v, { state: 'failed', seconds: '1.5s', reason: 'PERMISSION_DENIED: no USE CATALOG on main' })
})

test('tool chip: a long failure reason is cut at 120 characters with an ellipsis', () => {
  const v = toolCallView({ status: 'error', result: 'x'.repeat(200) })
  assert.equal(v.reason!.length, 120)
  assert.ok(v.reason!.endsWith('…'))
})

// --- "Thinking…" row (ux#33: never two progress signals at once)

const md = { kind: 'md', text: 'hi' }
const runningTool = { kind: 'toolcall', tc: { status: 'running' } }
const doneTool = { kind: 'toolcall', tc: { status: 'ok' } }

test('thinking row: shown while streaming with nothing rendered yet', () => {
  assert.equal(showThinkingRow({ streaming: true, segments: [] }), true)
})

test('thinking row: hidden while a tool chip is running', () => {
  assert.equal(showThinkingRow({ streaming: true, segments: [md, runningTool] }), false)
})

test('thinking row: hidden while a block is loading (its chip is the signal)', () => {
  assert.equal(showThinkingRow({ streaming: true, segments: [md, { kind: 'loading' }] }), false)
})

test('thinking row: shown after a finished tool while the model decides', () => {
  assert.equal(showThinkingRow({ streaming: true, segments: [md, doneTool] }), true)
})

test('thinking row: hidden while prose is streaming (the cursor is the signal) and when not streaming', () => {
  assert.equal(showThinkingRow({ streaming: true, segments: [md] }), false)
  assert.equal(showThinkingRow({ streaming: false, segments: [] }), false)
})

// --- action toolbar (ux#4: no Copy/Listen/PDF on an empty or failed row)

test('toolbar: shown on a finished answer with text', () => {
  assert.equal(showActionToolbar({ streaming: false, error: null, plainText: 'Hello', segments: [md] }), true)
})

test('toolbar: shown on a finished answer that is only a block', () => {
  assert.equal(showActionToolbar({ streaming: false, plainText: '', segments: [{ kind: 'block' }] }), true)
})

test('toolbar: hidden while streaming, on an empty row and on an errored row', () => {
  assert.equal(showActionToolbar({ streaming: true, plainText: 'Hello', segments: [md] }), false)
  assert.equal(showActionToolbar({ streaming: false, plainText: '', segments: [] }), false)
  assert.equal(showActionToolbar({ streaming: false, error: 'HTTP 500', plainText: '', segments: [] }), false)
})

test('toolbar: a trailing error notice makes it an error row even with prose before it', () => {
  const notice = { kind: 'error' as const, text: 'The answer stopped after an upstream failure.' }
  assert.equal(showActionToolbar({ streaming: false, notice, plainText: 'Partial response.', segments: [md] }), false)
})

test('toolbar: a stopped-early notice keeps it (the answer above is usable)', () => {
  const notice = { kind: 'stopped' as const, text: 'Stopped on the round limit.' }
  assert.equal(showActionToolbar({ streaming: false, notice, plainText: 'Partial data.', segments: [md] }), true)
})

// --- W1-2: the reasoning card's rules

const GENIE_RESULT = 'Revenue fell.\n\nSQL executado pelo Genie:\n```sql\nSELECT 1\n```\n\nResultado:\n| a |\n|---|\n| 1 |'

test('extractSql: reads the first sql fence of a Genie result, null when there is none', () => {
  assert.equal(extractSql(GENIE_RESULT), 'SELECT 1')
  assert.equal(extractSql('no code here'), null)
  assert.equal(extractSql('```python\nprint(1)\n```'), null)
  assert.equal(extractSql(undefined), null)
  assert.equal(extractSql('```SQL\nselect 2\n```'), 'select 2')
})

test('stripSqlFence: drops the fence and its lead-in line but keeps the rest', () => {
  const out = stripSqlFence(GENIE_RESULT)
  assert.ok(!out.includes('SELECT 1'))
  assert.ok(!out.includes('SQL executado'))
  assert.ok(out.includes('Revenue fell.'))
  assert.ok(out.includes('| a |'))
  assert.equal(stripSqlFence('plain'), 'plain')
})

test('stepKind: names the family of a tool call from its name', () => {
  assert.equal(stepKind('execute_python'), 'python')
  assert.equal(stepKind('ask_genie_one'), 'genieOne')
  assert.equal(stepKind('genie__abc'), 'genie')
  assert.equal(stepKind('vs__index'), 'vector')
  assert.equal(stepKind('mcp_x__y'), 'mcp')
  assert.equal(stepKind('mcpext__x'), 'mcp')
  assert.equal(stepKind('web_search'), 'web')
  assert.equal(stepKind('generate_image'), 'image')
  assert.equal(stepKind('uc__main__sales__orders'), 'uc')
  assert.equal(stepKind('web_fetch'), 'web')
})

test('stepKind (A30-1): artifact tools are artifacts; unknown or missing names are a neutral tool, never Unity Catalog', () => {
  for (const n of ['create_deck', 'update_deck', 'create_document', 'update_document', 'create_spreadsheet', 'update_spreadsheet']) {
    assert.equal(stepKind(n), 'artifact', n)
  }
  for (const n of ['update_chart', 'uc_query', 'uc', 'something_new', 'create_deck_x', 'xcreate_deck', '']) {
    assert.equal(stepKind(n), 'tool', n)
  }
  assert.equal(stepKind(undefined), 'tool')
  assert.equal(stepKind(null), 'tool')
})

test('artifactType (A30-1): deck, document or spreadsheet for the create/update tools, else null', () => {
  assert.equal(artifactType('create_deck'), 'deck')
  assert.equal(artifactType('update_deck'), 'deck')
  assert.equal(artifactType('create_document'), 'document')
  assert.equal(artifactType('update_document'), 'document')
  assert.equal(artifactType('create_spreadsheet'), 'spreadsheet')
  assert.equal(artifactType('update_spreadsheet'), 'spreadsheet')
  assert.equal(artifactType('update_chart'), null)
  assert.equal(artifactType('ask_genie_one'), null)
  assert.equal(artifactType(undefined), null)
})

test('toolKindCounts (A30-1): artifact and tool steps add no chip; a create_deck-only turn has none', () => {
  assert.deepEqual(toolKindCounts([{ name: 'create_deck' }]), [])
  assert.deepEqual(toolKindCounts([{ name: 'mystery' }, { name: undefined }]), [])
  assert.deepEqual(toolKindCounts([{ name: 'ask_genie_one' }, { name: 'create_deck' }, { name: 'mystery' }]), [{ kind: 'genieOne', count: 1 }])
  assert.ok(!toolKindCounts([{ name: 'create_deck' }]).some((k) => k.kind === 'uc'))
})

test('groupSegments: consecutive tool calls fold into one steps group at their position', () => {
  const tc = (id: string) => ({ kind: 'toolcall', tc: { id, status: 'ok' } })
  const items = groupSegments([{ kind: 'md' }, tc('a'), tc('b'), { kind: 'md' }, tc('c')], { leading: [], hasReasoning: false })
  assert.deepEqual(
    items.map((i) => (i.type === 'steps' ? `steps:${i.calls.map((c) => c.id).join('')}${i.tail ? ':tail' : ''}` : i.seg.kind)),
    ['md', 'steps:ab', 'md', 'steps:c:tail']
  )
})

test('groupSegments: reasoning or legacy calls open a lead group before the first prose', () => {
  const items = groupSegments([{ kind: 'md' }], { leading: [{ id: 'old' }], hasReasoning: false })
  assert.equal(items[0]!.type, 'steps')
  assert.equal((items[0] as { lead?: boolean }).lead, true)
  assert.deepEqual((items[0] as { calls: { id: string }[] }).calls.map((c) => c.id), ['old'])
  // reasoning with no tool calls at all: an empty lead group still carries the card
  const only = groupSegments([{ kind: 'md' }], { leading: [], hasReasoning: true })
  assert.equal(only[0]!.type, 'steps')
  assert.equal((only[0] as { calls: unknown[] }).calls.length, 0)
  // nothing to show: no group
  assert.equal(groupSegments([{ kind: 'md' }], { leading: [], hasReasoning: false })[0]!.type, 'seg')
})

test('groupSegments: legacy calls join a leading group instead of making a second one', () => {
  const items = groupSegments([{ kind: 'toolcall', tc: { id: 'n' } }, { kind: 'md' }], { leading: [{ id: 'old' }], hasReasoning: true })
  const steps = items.filter((i) => i.type === 'steps')
  assert.equal(steps.length, 1)
  assert.deepEqual((steps[0] as { calls: { id: string }[] }).calls.map((c) => c.id), ['old', 'n'])
  assert.equal((steps[0] as { lead?: boolean }).lead, true)
})

test('stepsSummary: counts steps, adds up the durations and flags a running one', () => {
  assert.deepEqual(stepsSummary([{ durationMs: 1400 }, { durationMs: 4100 }, { status: 'running', elapsedMs: 2000 }]), {
    count: 3,
    totalMs: 7500,
    running: true,
    failed: 0,
  })
  assert.deepEqual(stepsSummary([{ status: 'error', durationMs: 10 }, {}]), { count: 2, totalMs: 10, running: false, failed: 1 })
  assert.deepEqual(stepsSummary([]), { count: 0, totalMs: 0, running: false, failed: 0 })
})

test('toolKindCounts: one entry per family, in first-seen order, with counts', () => {
  const calls = [{ name: 'genie__a' }, { name: 'execute_python' }, { name: 'genie__b' }, { name: 'vs__i' }]
  assert.deepEqual(toolKindCounts(calls), [
    { kind: 'genie', count: 2 },
    { kind: 'python', count: 1 },
    { kind: 'vector', count: 1 },
  ])
  assert.deepEqual(toolKindCounts([]), [])
})

test('formatSeconds: one decimal under 10 s, whole seconds above, null for nothing', () => {
  assert.equal(formatSeconds(4210), '4.2s')
  assert.equal(formatSeconds(18400), '18s')
  assert.equal(formatSeconds(0), null)
  assert.equal(formatSeconds(null), null)
})

// B31-4: the object-form attachment the server stores for a ZIP or folder (read/skipped/members/skippedList)
test('coerceAttachmentItems: strings stay plain, a bundle object carries its counts and skipped list', () => {
  const raw = JSON.stringify([
    'report.pdf',
    { name: 'proj.zip', kind: 'folder', read: 2, skipped: 3, members: [{ path: 'a.md', chars: 5 }], skippedList: [{ path: 'logo.png', reason: 'unsupported_type' }, { path: '.env', reason: 'secret_like' }] },
    { name: 'plain-object' },
    7,
  ])
  const items = coerceAttachmentItems(raw)
  assert.deepEqual(items.map((i) => i.name), ['report.pdf', 'proj.zip', 'plain-object', '7'])
  assert.equal(items[0]!.bundle, undefined)
  assert.equal(items[2]!.bundle, undefined)
  const b = items[1]!.bundle!
  assert.equal(b.kind, 'folder')
  assert.equal(b.read, 2)
  assert.equal(b.skipped, 3)
  assert.deepEqual(b.skippedList, [{ path: 'logo.png', reason: 'unsupported_type' }, { path: '.env', reason: 'secret_like' }])
  // the string view older code reads is unchanged
  assert.deepEqual(coerceAttachments(raw), ['report.pdf', 'proj.zip', 'plain-object', '7'])
})
test('coerceAttachmentItems survives malformed bundle fields', () => {
  const items = coerceAttachmentItems([{ name: 'z.zip', kind: 'zip', read: 'x', skipped: -1, skippedList: 'nope' }])
  assert.equal(items[0]!.bundle!.read, 0)
  assert.equal(items[0]!.bundle!.skipped, 0)
  assert.deepEqual(items[0]!.bundle!.skippedList, [])
})

test('C-07: a call recorded as `uncertain` is drawn as failed with its reason, never as done', async () => {
  const { toolCallView } = await import('./logic.ts')
  const v = toolCallView({ status: 'uncertain', durationMs: 1200, result: 'ERROR: [mcp_call_uncertain] The call to create_issue was sent, but the turn was stopped before a reply' })
  assert.equal(v.state, 'failed')
  assert.match(String(v.reason), /mcp_call_uncertain/)
})
