import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyCompaction,
  coverableMessages,
  withCompactionMarkers,
  prepareCompactedReplay,
  manualCompaction,
  compactionContext,
  compactConversation,
  summarizeConversation,
  CompactionError,
  estimateTokens,
} from './compaction.ts'

// history rows as listMessages() returns them: string ids, ordered oldest first
const msg = (id: number, role: string, content = `texto ${id}`) => ({ id: String(id), role, content, tool_calls: null, blocks: null })
const thread = (n: number) =>
  Array.from({ length: n }, (_, i) => msg(i + 1, i % 2 === 0 ? 'user' : 'assistant'))

const fakeReq = { email: 'a@example.com', token: 't' }

test('applyCompaction uses the newest compaction whose anchor is in history', () => {
  const history = thread(10)
  const older = { id: '1', uptoMessageId: '4', content: 'antigo' }
  const newer = { id: '2', uptoMessageId: '7', content: 'novo' }
  const { summary, replay } = applyCompaction(history, [older, newer])
  assert.equal(summary?.id, '2')
  assert.deepEqual(replay.map((m) => m.id), ['8', '9', '10'])
})

test('applyCompaction ignores a compaction whose anchor is not in history (e.g. a regenerate cut)', () => {
  const history = thread(5)
  const k = { id: '1', uptoMessageId: '99', content: 'x' }
  const { summary, replay } = applyCompaction(history, [k])
  assert.equal(summary, null)
  assert.equal(replay.length, 5)
})

test('coverableMessages never folds a trailing unanswered user turn', () => {
  const replay = thread(5) // ends on user (id 5)
  const covered = coverableMessages(replay)
  assert.deepEqual(covered.map((m) => m.id), ['1', '2', '3', '4'])
})

test('coverableMessages keeps the recent tail verbatim and starts it on a user turn', () => {
  const replay = thread(12) // ends on assistant (id 12)
  const covered = coverableMessages(replay, { keepRecent: 4 })
  // cut = 12 - 4 = 8 (index), replay[8] is id 9 (user) → covers ids 1..8
  assert.equal(covered.at(-1)?.id, '8')
})

test('withCompactionMarkers places each divider right after its anchor message', () => {
  const history = thread(4)
  const out = withCompactionMarkers(history, [{ id: '7', uptoMessageId: '2', content: 'R', auto: true, messages: 2 }])
  assert.deepEqual(out.map((m) => m.id), ['1', '2', 'compaction-7', '3', '4'])
  const divider = out[2] as { role: string; compaction: { auto: boolean; uptoMessageId: string } }
  assert.equal(divider.role, 'compaction')
  assert.equal(divider.compaction.auto, true)
  assert.equal(divider.compaction.uptoMessageId, '2')
})

test('withCompactionMarkers returns the messages untouched when there are no compactions', () => {
  const history = thread(3)
  assert.equal(withCompactionMarkers(history, []), history)
})

test('compactionContext carries the summary as a system-facing memory note', () => {
  const text = compactionContext({ content: 'Fatos: receita 1.234' })
  assert.match(text, /Resumo da parte anterior/)
  assert.match(text, /Fatos: receita 1\.234$/)
})

test('prepareCompactedReplay leaves a short thread alone (no model call)', async () => {
  let called = false
  const history = thread(6)
  const out = await prepareCompactedReplay(fakeReq, {
    sessionId: '1',
    model: 'm',
    history,
    maxMessages: 40,
    compactions: [],
    compact: (async () => {
      called = true
    }) as never, // fake: the short thread must never reach it
  })
  assert.equal(called, false)
  assert.equal(out.summary, null)
  assert.equal(out.replay.length, 6)
})

test('prepareCompactedReplay folds an over-long replay into a summary and keeps the tail', async () => {
  const history = thread(50)
  const events: { status?: string }[] = []
  const out = await prepareCompactedReplay(fakeReq, {
    send: (e) => events.push(e),
    sessionId: '1',
    model: 'm',
    history,
    maxMessages: 40,
    compactions: [],
    compact: async (_req, args) => {
      assert.equal(args.auto, true)
      return { id: '9', uptoMessageId: args.covered.at(-1)?.id, content: 'R', auto: true, messages: args.covered.length }
    },
  })
  // the replay is what follows the anchor, and the anchor is the last covered message
  assert.equal(out.summary?.uptoMessageId, '46')
  assert.ok(out.replay.length <= 40)
  assert.equal(out.replay.at(-1)?.id, '50')
  assert.deepEqual(
    events.map((e) => e.status),
    ['running', 'done']
  )
})

test('prepareCompactedReplay falls back to the plain window when the summary fails', async () => {
  const history = thread(50)
  const events: { status?: string }[] = []
  const out = await prepareCompactedReplay(fakeReq, {
    send: (e) => events.push(e),
    sessionId: '1',
    model: 'm',
    history,
    maxMessages: 40,
    compactions: [],
    compact: async () => {
      throw new Error('gateway down')
    },
  })
  assert.equal(out.summary, null)
  assert.equal(out.replay.length, 50)
  assert.equal(events.at(-1)?.status, 'failed')
})

test('manualCompaction folds the thread so far and refuses when nothing new is there', async () => {
  const history = thread(5) // ends on user: id 5 is unanswered and stays out
  const seen: { covered: { id?: string | number }[]; auto?: boolean; instructions?: string }[] = []
  await manualCompaction(fakeReq, {
    sessionId: '1',
    model: 'm',
    history,
    instructions: 'foco em preços',
    list: async () => [],
    compact: async (_req, args) => {
      seen.push(args)
      return { id: '1' } as never // fake row: only the call arguments are asserted
    },
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.covered.at(-1)?.id, '4')
  assert.equal(seen[0]?.auto, false)
  assert.equal(seen[0]?.instructions, 'foco em preços')
})

test('manualCompaction throws nothing_to_compact on a lone user message', async () => {
  const history = [msg(1, 'user')]
  await assert.rejects(
    () => manualCompaction(fakeReq, { sessionId: '1', model: 'm', history, compact: (async () => ({})) as never, list: async () => [] }),
    (e: unknown) => e instanceof CompactionError && e.code === 'nothing_to_compact'
  )
})

test('summarizeConversation retries once when the model answers too briefly, then fails', async () => {
  const long = thread(40)
  let calls = 0
  await assert.rejects(
    () =>
      summarizeConversation({
        token: 't',
        model: 'm',
        messages: long,
        complete: async () => {
          calls++
          return { text: 'ok' }
        },
      }),
    /não devolveu o resumo/
  )
  assert.equal(calls, 2)
})

test('compactConversation anchors the saved row at the last covered message and folds the previous count', async () => {
  const covered = thread(4)
  let saved: Record<string, unknown> | null = null
  const row = await compactConversation(fakeReq, {
    sessionId: '1',
    model: 'm',
    previous: { content: 'antes', messages: 10 },
    covered,
    auto: false,
    summarize: async () => ({ summary: 'S'.repeat(300), usage: { prompt_tokens: 5, completion_tokens: 7 } }),
    save: async (_email, _token, _sessionId, r) => {
      saved = r
      return { ...r, id: '42' } as never // fake row echoing the saved fields
    },
  })
  const got = saved as unknown as Record<string, unknown> // assigned inside the callback
  assert.equal(got.uptoMessageId, '4')
  assert.equal(got.messages, 14)
  assert.equal(got.promptTokens, 5)
  assert.equal(row.id, '42')
})

test('estimateTokens grows with content and is zero for an empty thread', () => {
  assert.equal(estimateTokens([]), 0)
  assert.ok(estimateTokens([msg(1, 'user', 'a'.repeat(3500))]) > estimateTokens([msg(1, 'user', 'a')]))
})

test('CompactionError keeps main\'s own keys (only `code`): `code` is not a class field', () => {
  assert.deepEqual(Object.keys(new CompactionError('nothing_to_compact')), ['code'])
})

// D84 (SH1 r1, C4): a summary is stored once and replayed into every participant's later turns
const withTools = (shared: boolean) => [
  { id: '1', role: 'user', content: 'quanto vendemos?', tool_calls: null, blocks: null, ...(shared ? { shared: true } : {}) },
  {
    id: '2',
    role: 'assistant',
    content: 'Vendemos bastante.',
    blocks: null,
    ...(shared ? { shared: true } : {}),
    tool_calls: [{ id: 'c1', name: 'genie__sales', label: 'Vendas', args: { question: 'ARG-CANARY' }, result: 'RESULT-CANARY 1234', status: 'ok' }],
  },
]
async function transcriptOf(messages: unknown[]) {
  let seen = ''
  await summarizeConversation({
    token: 't',
    model: 'm',
    messages: messages as never,
    complete: (async (_t: string, _m: string, msgs: { content: string }[]) => {
      seen = msgs.map((x) => x.content).join('\n')
      return { text: 'x'.repeat(400), usage: null }
    }) as never,
  })
  return seen
}

test('C4: the summary input of a shared chat carries no tool payload (the calls are listed, withheld)', async () => {
  const seen = await transcriptOf(withTools(true))
  assert.ok(!seen.includes('ARG-CANARY') && !seen.includes('RESULT-CANARY'))
  assert.match(seen, /genie__sales/)
  assert.match(seen, /another participant of this chat/)
})

test('C4: a personal single-author chat keeps the full recap in its summary input', async () => {
  const seen = await transcriptOf(withTools(false))
  assert.ok(seen.includes('RESULT-CANARY'))
})

test('C4: the tool recap cache never serves a payload recapped for the author to a viewer who may not read it', async () => {
  const { buildToolRecap } = await import('./toolRecap.ts')
  const call = { id: 'c1', name: 'genie__sales', args: { q: 'CACHE-ARG' }, result: 'CACHE-RESULT', status: 'ok' }
  assert.ok(buildToolRecap([call], 'msg-cache-1').includes('CACHE-RESULT'))
  const hidden = buildToolRecap([{ ...call, args: null, result: null, payloadHidden: true }], 'msg-cache-1')
  assert.ok(!hidden.includes('CACHE-'))
})
