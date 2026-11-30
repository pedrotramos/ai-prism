// SH2 (design P2): the context seed for a user's NEW Genie conversation. Pure and injected-deps tests: no database, no gateway.
//
//   buildGenieSeedInput  viewer-scoped input only: never a tool payload, chart candidates, sources rows, reasoning or another member's prompt
//   seeded message       the exact format; seed <= 1,200 chars, whole message <= 2,000, the question last and intact
//   compaction reuse     only a payload_free summary whose range holds no other member's prompt; otherwise the auxiliary model
//   genieSeed            trigger (prior Genie use, history, GENIE_CONTEXT_SEED), usageKind genie_seed, 3 s / 400 tokens, failure -> skipped
//   askGenieSeeded       once per (session, space, user); a rejected seed is retried once without it (seed_source 'rejected')
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GENIE_SEED_MAX_CHARS,
  GENIE_SEED_CONTEXT_CHARS,
  GENIE_SEED_HEADER,
  buildGenieSeedInput,
  buildSeededQuestion,
  compactionSeed,
  genieSeed,
  genieSeedEnabled,
  askGenieSeeded,
  isSeedRejection,
  withContextSeed,
} from './genieSeed.ts'

type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any -- test fixtures

const V = 'viewer@test.invalid'
const O = 'other@test.invalid'

const CANARIES = ['CANARY-RESULT', 'CANARY-SQL', 'CANARY-CHART', 'CANARY-ROWS', 'CANARY-URL', 'CANARY-REASON', 'CANARY-OTHER-PROMPT', 'CANARY-ATTACH']

function thread(): Loose[] {
  return [
    { id: '1', role: 'user', content: 'Vendas por região em 2024?', sent_by: V, attachments: [{ name: 'a.txt', text: 'CANARY-ATTACH' }] },
    {
      id: '2',
      role: 'assistant',
      content: 'Veja {{block:0}}{{toolcall:abc}} o total é alto {{cite:1}} {{unc:2|42}}',
      blocks: [{ type: 'chart', title: 'Vendas por região' }],
      tool_calls: [{ name: 'genie__sp', args: { sql: 'CANARY-SQL' }, result: 'CANARY-RESULT' }],
      chart_candidates: 'CANARY-CHART',
      sources: [{ rows: 'CANARY-ROWS', explorerUrl: 'CANARY-URL' }],
      reasoning: 'CANARY-REASON',
      sent_by: O,
    },
    { id: '3', role: 'user', content: 'CANARY-OTHER-PROMPT', sent_by: O },
    { id: '4', role: 'assistant', content: 'Resposta à outra pessoa', sent_by: O },
    { id: '5', role: 'user', content: 'Agora só o Sul', sent_by: V },
  ]
}

test('buildGenieSeedInput: the viewer\'s prompts and the assistant text reach it; block placeholders become labels', () => {
  const out = buildGenieSeedInput(thread(), V)
  assert.match(out, /Vendas por região em 2024\?/)
  assert.match(out, /o total é alto/)
  assert.match(out, /\[chart: Vendas por região\]/, 'a block placeholder becomes its label')
  assert.match(out, /Agora só o Sul/)
  assert.doesNotMatch(out, /\{\{/, 'toolcall, cite and unc markers are gone')
})

test('buildGenieSeedInput: canaries in tool args/result, chart candidates, sources rows, reasoning, attachments and another member\'s prompt never reach it', () => {
  const out = buildGenieSeedInput(thread(), V)
  for (const c of CANARIES) assert.ok(!out.includes(c), `${c} leaked`)
})

test('buildGenieSeedInput: a message with no author is not the viewer\'s prompt; the caller of a legacy chat passes the creator as sent_by', () => {
  const out = buildGenieSeedInput([{ id: '1', role: 'user', content: 'ORFÃ', sent_by: null }], V)
  assert.doesNotMatch(out, /ORFÃ/)
})

test('buildSeededQuestion: the exact format, the question last and intact', () => {
  const r = buildSeededQuestion('escopo: vendas Sul', 'Quanto vendeu?')
  assert.equal(r.text, `${GENIE_SEED_HEADER}\nescopo: vendas Sul\n\nPergunta: Quanto vendeu?`)
  assert.equal(r.seedChars, 'escopo: vendas Sul'.length)
})

test('buildSeededQuestion: the context is cut first: seed <= 1,200 and the whole message <= 2,000, the question intact', () => {
  const long = 'x'.repeat(5000)
  const q = 'q'.repeat(900)
  const r = buildSeededQuestion(long, q)
  assert.ok(r.seedChars <= GENIE_SEED_CONTEXT_CHARS)
  assert.ok(r.text.length <= GENIE_SEED_MAX_CHARS, String(r.text.length))
  assert.ok(r.text.endsWith(`Pergunta: ${q}`), 'the question is last and whole')
  // a question that leaves no room: no seed at all, the plain question
  const big = 'z'.repeat(GENIE_SEED_MAX_CHARS)
  const none = buildSeededQuestion('contexto', big)
  assert.equal(none.text, big)
  assert.equal(none.seedChars, 0)
})

test('constants: 2,000 and 1,200; GENIE_CONTEXT_SEED=off is the kill switch', () => {
  assert.equal(GENIE_SEED_MAX_CHARS, 2000)
  assert.equal(GENIE_SEED_CONTEXT_CHARS, 1200)
  assert.equal(genieSeedEnabled({}), true)
  assert.equal(genieSeedEnabled({ GENIE_CONTEXT_SEED: 'on' }), true)
  assert.equal(genieSeedEnabled({ GENIE_CONTEXT_SEED: 'off' }), false)
  assert.equal(genieSeedEnabled({ GENIE_CONTEXT_SEED: ' OFF ' }), false)
})

// ---- compaction reuse ----------------------------------------------------------

const SUMMARY = '## Objetivo\nAnalisar vendas por região\n\n## Fatos e dados\nCANARY-FACT 12345\n\n## Decisões e preferências do usuário\nUsar o ano de 2024\n\n## Pendências\nnada'
const msgs = (extra: Loose[] = []): Loose[] => [
  { id: '1', role: 'user', content: 'p1', sent_by: V },
  { id: '2', role: 'assistant', content: 'r1', sent_by: V },
  ...extra,
  { id: '9', role: 'user', content: 'agora', sent_by: V },
]
const comp = (o: Loose = {}) => ({ id: '1', uptoMessageId: '2', content: SUMMARY, payloadFree: true, ...o })

test('compactionSeed: a payload_free summary over the viewer\'s own range is reused, trimmed to Objetivo and Decisões', () => {
  const s = compactionSeed(msgs(), [comp()], V)
  assert.ok(s)
  assert.match(s as string, /Analisar vendas por região/)
  assert.match(s as string, /Usar o ano de 2024/)
  assert.doesNotMatch(s as string, /CANARY-FACT/, 'the facts section (values) is not sent')
})

test('compactionSeed: not reusable when it is not payload_free (a summary of a personal chat can carry raw results)', () => {
  assert.equal(compactionSeed(msgs(), [comp({ payloadFree: false })], V), null)
  assert.equal(compactionSeed(msgs(), [comp({ payloadFree: undefined })], V), null)
})

test('compactionSeed: not reusable when another member\'s prompt falls in the range it covers', () => {
  const m = msgs()
  m[1] = { id: '2', role: 'user', content: 'do outro', sent_by: O }
  assert.equal(compactionSeed(m, [comp()], V), null)
})

test('compactionSeed: not reusable without the sections, over the cap after trimming, or when its anchor is not in the thread', () => {
  assert.equal(compactionSeed(msgs(), [comp({ content: '## Fatos e dados\nso fatos' })], V), null)
  assert.equal(compactionSeed(msgs(), [comp({ content: `## Objetivo\n${'o'.repeat(1300)}` })], V), null)
  assert.equal(compactionSeed(msgs(), [comp({ uptoMessageId: '77' })], V), null)
  assert.equal(compactionSeed(msgs(), [], V), null)
})

// ---- genieSeed ---------------------------------------------------------------------

const req = { email: V, token: 'tok' }
function deps(o: Loose = {}) {
  const calls: Loose = { complete: [], claims: 0, renews: 0, hasPrior: 0, thread: 0, compactions: 0 }
  const d = {
    env: {} as Loose,
    claim: async () => (calls.claims++, o.claim ?? true),
    renew: async () => (calls.renews++, true),
    release: async () => {},
    hasPriorGenieUse: async () => (calls.hasPrior++, o.prior ?? true),
    loadThread: async () => (calls.thread++, o.thread ?? thread()),
    listCompactions: async () => (calls.compactions++, o.compactions ?? []),
    complete: async (token: string, model: string, messages: Loose[], opts: Loose) => {
      calls.complete.push({ token, model, messages, opts })
      if (o.completeThrows) throw new Error('boom')
      return { text: o.text ?? 'Analisa vendas por região, ano 2024, foco no Sul.', usage: null }
    },
    ...(o.deps || {}),
  }
  return { d, calls }
}

test('genieSeed: no prior Genie use -> no seed and no auxiliary call (and no thread read)', async () => {
  const { d, calls } = deps({ prior: false })
  assert.equal(await genieSeed(req, '10', 'sp', { ...d, lang: 'pt' }), null)
  assert.equal(calls.complete.length, 0)
  assert.equal(calls.thread, 0)
})

test('genieSeed: GENIE_CONTEXT_SEED=off -> null, nothing read', async () => {
  const { d, calls } = deps()
  d.env = { GENIE_CONTEXT_SEED: 'off' }
  assert.equal(await genieSeed(req, '10', 'sp', { ...d, lang: 'pt' }), null)
  assert.equal(calls.hasPrior + calls.thread + calls.complete.length, 0)
})

test('genieSeed: a chat with no history before this turn -> null', async () => {
  const { d } = deps({ thread: [{ id: '1', role: 'user', content: 'só a pergunta atual', sent_by: V }] })
  assert.equal(await genieSeed(req, '10', 'sp', { ...d, lang: 'pt' }), null)
})

test('genieSeed: the auxiliary call uses the viewer\'s token, genie_seed as usage kind, a 400-token cap and a 3 s budget; the input is the viewer-scoped thread', async () => {
  const { d, calls } = deps()
  const r = await genieSeed(req, '10', 'sp', { ...d, lang: 'pt' })
  assert.deepEqual(r, { text: 'Analisa vendas por região, ano 2024, foco no Sul.', source: 'aux' })
  assert.equal(calls.complete.length, 1)
  const c = calls.complete[0]
  assert.equal(c.token, 'tok')
  assert.equal(c.model, 'databricks-claude-haiku-5-5')
  assert.equal(c.opts.usageKind, 'genie_seed')
  assert.equal(c.opts.maxTokens, 400)
  assert.equal(c.opts.reasoningEffort, 'low')
  assert.ok(c.opts.signal instanceof AbortSignal, 'a 3 s budget')
  const sent = JSON.stringify(c.messages)
  for (const k of CANARIES) assert.ok(!sent.includes(k), `${k} was sent to the model`)
  assert.match(sent, /Vendas por região em 2024/)
  assert.doesNotMatch(sent, /Agora só o Sul/, 'the turn\'s own prompt is the question, not history')
  assert.match(c.messages[0].content, /1[.,]?200/, 'the prompt states the cap')
})

test('genieSeed: the summary is cut to 1,200 characters', async () => {
  const { d } = deps({ text: 'a'.repeat(3000) })
  const r = await genieSeed(req, '10', 'sp', { ...d, lang: 'pt' })
  assert.equal(r?.source, 'aux')
  assert.ok((r?.text.length ?? 0) <= GENIE_SEED_CONTEXT_CHARS)
})

test('genieSeed: an auxiliary failure or an empty text -> skipped (the plain question goes)', async () => {
  assert.deepEqual(await genieSeed(req, '10', 'sp', { ...deps({ completeThrows: true }).d, lang: 'pt' }), { text: '', source: 'skipped' })
  assert.deepEqual(await genieSeed(req, '10', 'sp', { ...deps({ text: '   ' }).d, lang: 'pt' }), { text: '', source: 'skipped' })
})

test('genieSeed: a compaction covering another member\'s prompt is NOT reused (the auxiliary model is called); one over the viewer\'s own turns is (0 calls)', async () => {
  const foreign = deps({ compactions: [comp({ uptoMessageId: '4' })] })
  const r1 = await genieSeed(req, '10', 'sp', { ...foreign.d, lang: 'pt' })
  assert.equal(r1?.source, 'aux')
  assert.equal(foreign.calls.complete.length, 1)

  const own = deps({
    thread: [
      { id: '1', role: 'user', content: 'p1', sent_by: V },
      { id: '2', role: 'assistant', content: 'r1', sent_by: V },
      { id: '9', role: 'user', content: 'agora', sent_by: V },
    ],
    compactions: [comp()],
  })
  const r2 = await genieSeed(req, '10', 'sp', { ...own.d, lang: 'pt' })
  assert.equal(r2?.source, 'compaction')
  assert.match(r2?.text ?? '', /Analisar vendas por região/)
  assert.equal(own.calls.complete.length, 0, 'zero auxiliary calls')
})

// ---- askGenieSeeded -----------------------------------------------------------------

const ctx = (d: Loose) => ({ ...req, sessionId: '10', spaceId: 'sp', lang: 'pt', seedDeps: { ...d, lang: 'pt' } })

test('askGenieSeeded: an existing conversation -> the plain question, no seed read at all (once per session, space, user)', async () => {
  const { d, calls } = deps()
  const asked: string[] = []
  const r = await askGenieSeeded({ ...ctx(d), question: 'Q?', existingConvId: 'conv-1', ask: async (q: string) => (asked.push(q), 'ok') })
  assert.deepEqual(asked, ['Q?'])
  assert.equal(r.seed, null)
  assert.equal(calls.hasPrior + calls.complete.length, 0)
})

test('askGenieSeeded: a new conversation after prior Genie use sends ONE message: header, seed, then the question', async () => {
  const { d } = deps()
  const asked: string[] = []
  const r = await askGenieSeeded({ ...ctx(d), question: 'Quanto vendeu?', existingConvId: null, ask: async (q: string) => (asked.push(q), 'ok') })
  assert.equal(asked.length, 1)
  assert.ok(asked[0]?.startsWith(GENIE_SEED_HEADER))
  assert.ok(asked[0]?.endsWith('Pergunta: Quanto vendeu?'))
  assert.equal(r.seed?.source, 'aux')
  assert.equal(r.seed?.text, 'Analisa vendas por região, ano 2024, foco no Sul.', 'the text the tool call records as arguments.contextSeed')
  assert.equal(r.seed?.chars, 'Analisa vendas por região, ano 2024, foco no Sul.'.length)
})

test('askGenieSeeded: no prior use -> the plain question and no seed record', async () => {
  const { d } = deps({ prior: false })
  const asked: string[] = []
  const r = await askGenieSeeded({ ...ctx(d), question: 'Q?', existingConvId: null, ask: async (q: string) => (asked.push(q), 'ok') })
  assert.deepEqual(asked, ['Q?'])
  assert.equal(r.seed, null)
})

test('askGenieSeeded: an auxiliary failure sends the plain question and records skipped', async () => {
  const { d } = deps({ completeThrows: true })
  const asked: string[] = []
  const r = await askGenieSeeded({ ...ctx(d), question: 'Q?', existingConvId: null, ask: async (q: string) => (asked.push(q), 'ok') })
  assert.deepEqual(asked, ['Q?'])
  assert.deepEqual(r.seed, { source: 'skipped', chars: 0, text: '' })
})

test('askGenieSeeded: Genie rejects the seeded question (EXCEEDED_MAX_TOKEN_LENGTH_EXCEPTION) -> retried ONCE without the seed, recorded rejected', async () => {
  const { d } = deps()
  const asked: string[] = []
  const r = await askGenieSeeded({
    ...ctx(d),
    question: 'Q?',
    existingConvId: null,
    ask: async (q: string) => {
      asked.push(q)
      if (q.startsWith(GENIE_SEED_HEADER)) throw Object.assign(new Error('Genie não conseguiu responder (status: FAILED).'), { errorType: 'EXCEEDED_MAX_TOKEN_LENGTH_EXCEPTION' })
      return 'answer'
    },
  })
  assert.equal(asked.length, 2)
  assert.equal(asked[1], 'Q?')
  assert.equal(r.value, 'answer')
  assert.equal(r.seed?.source, 'rejected')
  assert.equal(r.seed?.text, '', 'nothing was sent, so no contextSeed on the tool call')
  assert.ok((r.seed?.chars ?? 0) > 0, 'the attempted size is kept for observability')
})

test('askGenieSeeded: an unrelated error (or an abort) is not retried', async () => {
  const { d } = deps()
  let n = 0
  await assert.rejects(
    askGenieSeeded({ ...ctx(d), question: 'Q?', existingConvId: null, ask: async () => (n++, Promise.reject(new Error('Genie demorou demais para responder.'))) }),
    /demorou demais/
  )
  assert.equal(n, 1)
})

test('isSeedRejection: only the three structured size/context error types; never a status alone, a timeout, a 5xx or an abort', () => {
  for (const status of [400, 403, 404, 422, 500]) assert.equal(isSeedRejection(Object.assign(new Error('x'), { status })), false, String(status))
  for (const t of ['EXCEEDED_MAX_TOKEN_LENGTH_EXCEPTION', 'CONTEXT_EXCEEDED_EXCEPTION', 'LOCAL_CONTEXT_EXCEEDED_EXCEPTION']) {
    assert.equal(isSeedRejection(Object.assign(new Error('x'), { errorType: t })), true, t)
  }
  assert.equal(isSeedRejection(new Error('Genie demorou demais para responder.')), false)
  assert.equal(isSeedRejection(Object.assign(new Error('x'), { name: 'AbortError' })), false)
})

test('withContextSeed: the text that was sent is recorded as arguments.contextSeed; nothing sent -> the arguments are untouched', () => {
  assert.deepEqual(withContextSeed({ question: 'Q' }, { source: 'aux', chars: 3, text: 'ctx' }), { question: 'Q', contextSeed: 'ctx' })
  assert.deepEqual(withContextSeed({ question: 'Q' }, { source: 'rejected', chars: 3, text: '' }), { question: 'Q' })
  assert.deepEqual(withContextSeed({ question: 'Q' }, null), { question: 'Q' })
  assert.deepEqual(withContextSeed({ question: 'Q' }, undefined), { question: 'Q' })
})

test('askGenieSeeded: the claim is given back (failed) when the ask fails, and kept (not failed) when it answers; a lost claim goes plain', async () => {
  const log: boolean[] = []
  const mk = (o: Loose = {}) => ctx({ ...deps(o).d, release: async (_e: string, _t: string, _s: string, _p: string, failed: boolean) => void log.push(failed) })
  await askGenieSeeded({ ...mk(), question: 'Q?', existingConvId: null, ask: async () => 'ok' })
  await assert.rejects(askGenieSeeded({ ...mk(), question: 'Q?', existingConvId: null, ask: async () => Promise.reject(new Error('Genie demorou demais')) }), /demorou/)
  assert.deepEqual(log, [false, true])
  const asked: string[] = []
  const lost = await askGenieSeeded({ ...mk({ claim: false }), question: 'Q?', existingConvId: null, ask: async (q: string) => (asked.push(q), 'ok') })
  assert.deepEqual(asked, ['Q?'])
  assert.equal(lost.seed, null)
  assert.deepEqual(log, [false, true], 'nothing held, nothing released')
})

test('askGenieSeeded: a database error while claiming or reading means no summary is sent, and the question still goes', async () => {
  for (const broken of [{ deps: { claim: async () => Promise.reject(new Error('ECONNREFUSED')) } }, { deps: { hasPriorGenieUse: async () => Promise.reject(new Error('db down')) } }, { deps: { loadThread: async () => Promise.reject(new Error('db down')) } }]) {
    const asked: string[] = []
    const r = await askGenieSeeded({ ...ctx(deps(broken).d), question: 'Q?', existingConvId: null, ask: async (q: string) => (asked.push(q), 'ok') })
    assert.deepEqual(asked, ['Q?'])
    assert.equal(r.seed, null)
  }
})

test('askGenieSeeded: a retry only on the structured type/status; an error whose TEXT names a size type is not a rejection', async () => {
  const { d } = deps()
  let n = 0
  await assert.rejects(
    askGenieSeeded({ ...ctx(d), question: 'Q?', existingConvId: null, ask: async () => (n++, Promise.reject(new Error('Genie falhou: LOCAL_CONTEXT_EXCEEDED_EXCEPTION'))) }),
    /LOCAL_CONTEXT/
  )
  assert.equal(n, 1)
})

test('askGenieSeeded: a status-only 4xx is not a structured size/context rejection and must not retry', async () => {
  const { d } = deps()
  let n = 0
  await assert.rejects(
    askGenieSeeded({
      ...ctx(d),
      question: 'Q?',
      existingConvId: null,
      ask: async () => (n++, Promise.reject(Object.assign(new Error('permission denied'), { status: 403 }))),
    }),
    /permission denied/
  )
  assert.equal(n, 1, 'a status-only client error must not trigger a second Genie ask')
})

test('askGenieSeeded: the claim is renewed before the seeded ask and again before the plain fallback ask; a lost claim goes plain, a renew error fails closed', async () => {
  const { d, calls } = deps()
  const asked: string[] = []
  await askGenieSeeded({
    ...ctx(d), question: 'Q?', existingConvId: null,
    ask: async (q: string) => {
      asked.push(q)
      if (q.startsWith(GENIE_SEED_HEADER)) throw Object.assign(new Error('x'), { errorType: 'CONTEXT_EXCEEDED_EXCEPTION' })
      return 'ok'
    },
  })
  assert.equal(asked.length, 2)
  assert.equal(calls.renews, 2, 'one renew per ask')
  const lost = deps()
  const plain: string[] = []
  const r = await askGenieSeeded({ ...ctx({ ...lost.d, renew: async () => false }), question: 'Q?', existingConvId: null, ask: async (q: string) => (plain.push(q), 'ok') })
  assert.deepEqual(plain, ['Q?'])
  assert.equal(r.seed, null)
  const broken: string[] = []
  await askGenieSeeded({ ...ctx({ ...lost.d, renew: async () => Promise.reject(new Error('db down')) }), question: 'Q?', existingConvId: null, ask: async (q: string) => (broken.push(q), 'ok') })
  assert.deepEqual(broken, ['Q?'])
})
