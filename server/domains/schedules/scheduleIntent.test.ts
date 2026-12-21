// sched-g-journey-fix, defect 1: "repita a cada hora" / "Me responda isso a cada hora" never offered propose_schedule. The regex needed a verb from a short list and the intent
// classifier could not return `schedule`. The classifier now decides (authoritative when it ran), the regex is the fast-path / fallback, and the gate opens on any cadence signal.
//
//   node --test server/domains/schedules/scheduleIntent.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

type Loose = any
process.env.DATABRICKS_HOST = 'https://gateway.invalid'
const { detectCapabilities, shouldClassifyIntent } = (await import('../chat/blocks.ts')) as Loose
const router = await import('../chat/intentRouter.ts')
const llm = await import('../../llm.ts')

const fake = (schedule: boolean | undefined) => ({ intents: { deck: false, spreadsheet: false, image: false, document: false, data: false, ...(schedule === undefined ? {} : { schedule }) } })

// [phrasing, what a correct classifier answers]
const TABLE: [string, boolean][] = [
  ['repita a cada hora', true],
  ['Me responda isso a cada hora', true],
  ['repete isso toda segunda às 8h', true],
  ['me avise todo dia de manhã sobre o dólar', true],
  ['diariamente, me diga o preço do bitcoin', true],
  ['de hora em hora, atualize o preço do ouro', true],
  ['faça isso a cada 30 minutos', true],
  ['toda sexta me lembre de revisar o pipeline', true],
  ['every hour tell me the bitcoin price', true],
  ['repeat this every Monday morning', true],
  ['answer this daily at 9am', true],
  ['keep checking this hourly and ping me', true],
  ['do this again every 2 hours', true],
  ['repite esto cada hora', true],
  ['respóndeme esto todos los lunes', true],
  ['avísame cada semana cómo va el dólar', true],
  ['cada día a las 8 dime el clima', true],
  // negatives: a question ABOUT schedules, a cadence inside the data asked now, a one-off, plain chat
  ['como funcionam os agendamentos?', false],
  ['what does weekly mean?', false],
  ['mostre o gráfico de vendas por hora de hoje', false],
  ['qué significa mensual?', false],
  ['qual o preço do bitcoin agora?', false],
  ['faça um deck sobre churn', false],
  ['what time is it', false],
  ['explique como funciona um cron', false],
  ['escreva um poema sobre o mar', false],
  ['summarize this text', false],
  ['qué hora es', false],
  ['quanto é 2+2?', false],
]

test('table: >= 20 phrasings, pt/en/es, positives and negatives', () => {
  assert.ok(TABLE.length >= 20)
  assert.ok(TABLE.filter(([, v]) => v).length >= 10 && TABLE.filter(([, v]) => !v).length >= 10)
})

test('detectCapabilities: a classifier yes turns it on (any verb, any language); a classifier no on a plain turn leaves it off', () => {
  for (const [text, want] of TABLE) assert.equal(detectCapabilities(text, [], { classifier: fake(want) }).schedule, want, text)
})

// sched-intent: the classifier can ADD a yes, never veto the regex (a missed proposal costs the user a retry, a false one costs the model one unused tool)
test('the classifier cannot veto a recurring request; a regex miss does not override its "yes"', () => {
  assert.equal(detectCapabilities('agende isso todo dia', [], { classifier: fake(false) }).schedule, true)
  assert.equal(detectCapabilities('analise as vendas a cada hora', [], { classifier: fake(false) }).schedule, true)
  assert.equal(detectCapabilities('Me responda isso a cada hora', [], { classifier: fake(true) }).schedule, true)
})

test('a classifier without a schedule verdict (older reply) leaves the regex fast-path in charge', () => {
  assert.equal(detectCapabilities('agende isso todo dia', [], { classifier: fake(undefined) }).schedule, true)
  assert.equal(detectCapabilities('quanto é 2+2?', [], { classifier: fake(undefined) }).schedule, false)
})

test('regex fallback (no classifier): the two reported phrasings and their en/es siblings turn schedule on', () => {
  for (const t of ['repita a cada hora', 'Me responda isso a cada hora', 'repeat this every hour', 'repite esto cada hora', 'responde esto todos los lunes', 'answer this every Monday']) {
    assert.equal(detectCapabilities(t, [], {}).schedule, true, t)
  }
})

test('regex fallback: a question about schedules or about what a word means is not a request', () => {
  for (const t of ['what does weekly mean?', 'qual o preço do bitcoin agora?', 'why does the sun rise every day?']) {
    assert.equal(detectCapabilities(t, [], {}).schedule, false, t)
  }
})

test('the gate: any cadence phrasing opens the classifier, even with no artifact or data noun; plain chat still skips it', () => {
  for (const [text, want] of TABLE) if (want) assert.equal(shouldClassifyIntent(text, [], {}), true, text)
  for (const t of ['quanto é 2+2?', 'qual a capital da França?', 'hello']) assert.equal(shouldClassifyIntent(t, [], {}), false, t)
})

// ---- the classifier itself -------------------------------------------------------------------------------------------------------------------------------------------

async function ask(content: string, text = 'repita a cada hora') {
  const real = globalThis.fetch
  let body: Loose = null
  globalThis.fetch = (async (_u: unknown, init: Loose) => {
    body = JSON.parse(init.body)
    return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 })
  }) as Loose
  try {
    return { out: await llm.classifyIntent('tok', text), body }
  } finally {
    globalThis.fetch = real
  }
}

test('classifier prompt: the schema carries "schedule" with the recurring-request rule and its two exclusions', async () => {
  const { body } = await ask('{"deck":false,"spreadsheet":false,"image":false,"document":false,"data":false,"schedule":true')
  const sys: string = body.messages[0].content
  assert.match(sys, /"schedule":bool/)
  assert.match(sys, /schedule:[^\n]*(?:repeat|recur)/i)
  assert.match(sys, /ABOUT schedules/)
  assert.match(sys, /a cadence that is (?:merely )?(?:the subject|part) of the data/i)
})

test('classifier parse: schedule true / false / absent', async () => {
  assert.equal((await ask('{"deck":false,"spreadsheet":false,"image":false,"document":false,"data":false,"schedule":true')).out!.intents.schedule, true)
  assert.equal((await ask('{"deck":false,"spreadsheet":false,"image":false,"document":false,"data":false,"schedule":false')).out!.intents.schedule, false)
  assert.equal((await ask('{"deck":false,"spreadsheet":false,"image":false,"document":false,"data":false')).out!.intents.schedule, undefined)
  assert.equal((await ask('{"deck":false,"schedule":"yes"')).out!.intents.schedule, undefined)
})

// ---- the router (race is the default: a confident OpenJev verdict must not drop the schedule verdict) ------------------------------------------------------------------

test('routeIntent race: a cadence turn waits for the classifier and carries its schedule verdict even when OpenJev is confident', async () => {
  router.resetIntentRouterForTests()
  const real = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = (async (u: string, init: Loose) => {
    urls.push(String(u))
    if (String(u).includes('systemone')) {
      const answers = Object.fromEntries(Object.keys(JSON.parse(init.body).questions).map((k) => [k, { noul: 0.01 }]))
      return new Response(JSON.stringify({ answers }), { status: 200 })
    }
    await new Promise((r) => setTimeout(r, 40)) // OpenJev answers first, so its confident verdict is what the turn would use
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"deck":false,"spreadsheet":false,"image":false,"document":false,"data":false,"schedule":true' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 })
  }) as Loose
  const prev = process.env.INTENT_ROUTER
  delete process.env.INTENT_ROUTER
  try {
    const r: Loose = await router.routeIntent({ token: 'tok' }, 'Me responda isso a cada hora', [], {})
    assert.equal(r.intents.schedule, true)
    assert.equal(detectCapabilities('Me responda isso a cada hora', [], { classifier: r }).schedule, true)
  } finally {
    globalThis.fetch = real
    if (prev !== undefined) process.env.INTENT_ROUTER = prev
  }
})

// ---- QA r1 (sched-g-journey-fix): with NO classifier verdict the fallback is narrow and high-precision -------------------------------------------------------------------
// SUPERSEDED by sched-intent (2026-12-18): the user asked for the opposite trade-off. A cadence with its unit, a watch/notify verb or an explicit "agende" offers the tool on its own; only a
// topic question, a "what does X mean" and a one-off stay out. See scheduleGating.test.ts for the corpus.

test('routeIntent fallback: OpenJev confidence does not turn a schedule topic or a one-off request into a schedule when Haiku fails', async () => {
  router.resetIntentRouterForTests()
  const real = globalThis.fetch
  globalThis.fetch = (async (u: string, init: Loose) => {
    if (String(u).includes('systemone')) {
      const answers = Object.fromEntries(Object.keys(JSON.parse(init.body).questions).map((k) => [k, { noul: 0.01 }]))
      return new Response(JSON.stringify({ answers }), { status: 200 })
    }
    return new Response('unavailable', { status: 503 })
  }) as Loose
  const prev = process.env.INTENT_ROUTER
  delete process.env.INTENT_ROUTER
  try {
    const results = []
    for (const text of ['O que é um agendamento recorrente?', 'Agende isso só uma vez amanhã.']) {
      router.resetIntentRouterForTests()
      const routed: Loose = await router.routeIntent({ token: 'tok' }, text, [], {})
      results.push(detectCapabilities(text, [], { classifier: routed }).schedule)
    }
    assert.deepEqual(results, [false, false])
  } finally {
    globalThis.fetch = real
    if (prev !== undefined) process.env.INTENT_ROUTER = prev
  }
})

test('regex fallback (no verdict): never proposes on a topic question or a one-off', () => {
  for (const t of [
    'O que é um agendamento recorrente?', 'como funciona o agendamento?', 'what is a recurring schedule?', 'qué es una tarea programada?',
    'Agende isso só uma vez amanhã.', 'schedule this just once tomorrow', 'agéndame esto solo una vez', 'me avise uma única vez amanhã às 9h',
  ]) assert.equal(detectCapabilities(t, [], {}).schedule, false, t)
})

test('regex fallback (no verdict): a cadence inside a data question is now offered too (cheap false positive, nothing is scheduled without the click)', () => {
  for (const t of ['Analise as vendas a cada hora do último dia.', 'compare as vendas toda semana', 'vendas a cada hora', 'toda segunda', 'daily', 'agende isso', 'schedule this']) assert.equal(detectCapabilities(t, [], {}).schedule, true, t)
})

test('regex fallback (no verdict): an imperative request verb + a cadence still proposes (pt, en, es)', () => {
  for (const t of [
    'repita a cada hora', 'Me responda isso a cada hora', 'me avise toda segunda às 8h', 'me mande o dólar todo dia', 'repeat this every hour', 'send me the price every Monday', 'remind me daily',
    'repite esto cada hora', 'avísame cada semana', 'mándame un resumen todos los lunes', 'agende essa análise para todo dia útil', 'schedule this report weekly',
  ]) assert.equal(detectCapabilities(t, [], {}).schedule, true, t)
})
