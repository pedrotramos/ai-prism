// sched-intent: a natural recurring request (pt-BR, en, es) offers propose_schedule, whatever the model and whatever the classifier said. A false positive is cheap (the model
// simply does not call the tool, and nothing is scheduled without the user's click on the card); a miss costs the user a retry, so the gate leans to offering.
//
//   node --test server/domains/schedules/scheduleGating.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
type Loose = any
process.env.DATABRICKS_HOST = 'https://gateway.invalid'
const { detectCapabilities, shouldClassifyIntent, wantsLiveData } = (await import('../chat/blocks.ts')) as Loose
const { webSearchForTurn } = (await import('../web/webSearch/index.ts')) as Loose // used by the merged QA round below

const POSITIVE: string[] = [
  // pt-BR (the first five are the phrasings that failed live on ws3, 2026-12-18)
  'Busque para mim o preço da ação da anthropic a cada hora.',
  'Você errou, ela fez IPO recentemente. Quero essa info toda hora cheia.',
  'Execute essa tarefa uma vez por hora.',
  'Agende uma tarefa para extrair o preço de BTC hora a hora.',
  'extraia o preço de BTC hora a hora',
  'a cada hora',
  'todo dia às 9h me mande o resumo das vendas',
  'toda segunda me lembre de revisar o pipeline',
  'me avise quando o dólar passar de R$ 6',
  'monitore o preço do ouro',
  'acompanhe o preço do bitcoin para mim',
  'toda manhã me traga as notícias do mercado',
  'a cada 15 minutos verifique o status do serviço',
  'diariamente envie o relatório de churn',
  'todos os dias de manhã me diga o clima',
  'de hora em hora, atualize o preço do ouro',
  // en
  'every hour check the bitcoin price',
  'every morning send me the news',
  'notify me when the price drops below 100',
  'monitor the Anthropic stock price',
  'run this once an hour',
  'every Monday at 8am summarize my inbox',
  'hourly updates on ETH please',
  'check this daily',
  'schedule this to run every weekday',
  'keep an eye on the BTC price',
  'set up a recurring report',
  'each day at 9 send me the weather',
  'let me know when the stock hits 150',
  // es
  'cada hora dime el precio del bitcoin',
  'todos los días a las 8 mándame el resumen',
  'cada mañana envíame las noticias',
  'avísame cuando el dólar suba de 6',
  'monitorea el precio del oro',
  'una vez por hora consulta el precio',
  'cada lunes revisa mis ventas',
  'programa esto para que corra cada día',
  'de hora en hora actualiza el precio',
  'a diario dime el clima',
  // written numbers and other forms (QA r1)
  'de duas em duas horas, confira o preço do ouro',
  'a cada duas horas, confira o dólar',
  'de 2 em 2 horas verifique o status',
  'a cada três dias me mande o relatório',
  'uma vez a cada dia me avise',
  'duas vezes por dia me diga o clima',
  'every two hours check the price',
  'check the stock price every other day',
  'every twelve hours send me the report',
  'three times a day remind me to hydrate',
  'dos veces al día, revisa el precio del oro',
  'cada dos horas, revisa el tipo de cambio',
  'cada tres días envíame el resumen',
  'cada otro día revisa el precio',
  'de 3 en 3 horas revisa el dólar',
  // sub-hour and adjective forms (QA r2)
  'a cada meia hora, confira o preço do ouro',
  'a cada quinze minutos, verifique o status',
  'every half hour, check the stock price',
  'every fifteen minutes, check the status',
  'cada media hora, revisa el precio del oro',
  'cada quince minutos, revisa el estado',
  'cada cuarto de hora revisa el dólar',
  'me mande o relatório diário',
  'send me a daily report',
  'envíame el informe semanal',
]
const NEGATIVE: string[] = [
  'quanto é 2+2?',
  'qual a capital da França?',
  'hello',
  'what does weekly mean?',
  'como funcionam os agendamentos?',
  'qué significa mensual?',
  'qual o preço do bitcoin agora?',
  'faça um deck sobre churn',
  'just once, tell me the bitcoin price',
  'só uma vez, me diga o preço do bitcoin',
  'explain how cron works',
  'resuma este texto',
  'what time is it',
  'escreva um poema sobre o mar',
  'I have a question about daily reports',
  'uma dúvida sobre os relatórios diários',
  'tengo una duda sobre los informes diarios',
]

test('corpus: >= 25 positives across pt/en/es, plus negatives', () => {
  assert.ok(POSITIVE.length >= 25 && NEGATIVE.length >= 10)
})

test('regex only (no classifier): every positive offers the schedule tool, every negative does not', () => {
  for (const t of POSITIVE) assert.equal(detectCapabilities(t, [], {}).schedule, true, `positive: ${t}`)
  for (const t of NEGATIVE) assert.equal(detectCapabilities(t, [], {}).schedule, false, `negative: ${t}`)
})

test('a classifier "no" does not veto a recurring request (offering is cheap, a miss costs a retry)', () => {
  const no = { intents: { deck: false, spreadsheet: false, image: false, document: false, data: false, schedule: false } }
  for (const t of POSITIVE) assert.equal(detectCapabilities(t, [], { classifier: no }).schedule, true, t)
})

test('a classifier "yes" still turns it on when the regex misses', () => {
  const yes = { intents: { deck: false, spreadsheet: false, image: false, document: false, data: false, schedule: true } }
  assert.equal(detectCapabilities('faz isso pra mim periodicamente, valeu', [], { classifier: yes }).schedule, true)
})

test('follow-up across turns: a short reply after a recurring request keeps the tool on', () => {
  const history = [
    { role: 'user', content: 'Busque o preço do BTC a cada hora', blocks: [] },
    { role: 'assistant', content: 'O BTC está a US$ 100.000.', blocks: [] },
  ]
  assert.equal(detectCapabilities('sim, pode configurar isso', history, {}).schedule, true)
  assert.equal(detectCapabilities('Quero essa info toda hora cheia', history, {}).schedule, true)
  const unrelated = [
    { role: 'user', content: 'qual a capital da França?', blocks: [] },
    { role: 'assistant', content: 'Paris.', blocks: [] },
  ]
  assert.equal(detectCapabilities('obrigado', unrelated, {}).schedule, false)
})

test('the gate that opens the classifier still skips trivial chat, and opens on every positive', () => {
  for (const t of ['quanto é 2+2?', 'qual a capital da França?', 'hello']) assert.equal(shouldClassifyIntent(t, [], {}), false, t)
  for (const t of POSITIVE) assert.equal(shouldClassifyIntent(t, [], {}), true, t)
})

test('wantsLiveData: prices, quotes and news in pt/en/es; not plain chat', () => {
  for (const t of ['preço da ação da anthropic', 'cotação do dólar hoje', 'bitcoin price now', 'latest news about OpenAI', 'precio del oro hoy', 'últimas notícias da Selic', '¿Cuál es el pronóstico del tiempo para mañana?', 'pronostico para hoy']) assert.equal(wantsLiveData(t), true, t)
  for (const t of ['quanto é 2+2?', 'escreva um poema', 'hello']) assert.equal(wantsLiveData(t), false, t)
})

// ---- web search on a live-data ask ---------------------------------------------------------------------------------------------------------------------------

test('webSearchForTurn: a live-data ask registers the managed search even before its first probe lands (cold process); a plain turn still waits', async () => {
  const { webSearchForTurn } = (await import('../web/webSearch/index.ts')) as Loose
  const env = { WEB_SEARCH_BACKEND: 'auto' }
  assert.equal(webSearchForTurn({ token: undefined, email: 'cold-a@x.test', toolPolicy: {}, modelTools: true, env }).registered, false)
  assert.equal(webSearchForTurn({ token: undefined, email: 'cold-b@x.test', toolPolicy: {}, modelTools: true, env, liveData: true }).registered, true)
  // the kill-switch and the org policy still win
  assert.equal(webSearchForTurn({ token: undefined, email: 'cold-c@x.test', toolPolicy: { 'web-search': false }, modelTools: true, env, liveData: true }).registered, false)
  assert.equal(webSearchForTurn({ token: undefined, email: 'cold-d@x.test', toolPolicy: {}, modelTools: true, env: { WEB_SEARCH_DISABLED: '1' }, liveData: true }).registered, false)
})

// ---- intent-tool-fallback: an explicit web request must reach the web search -----------------------------------------------------------------------------------

const EXPLICIT_WEB = [
  'Busque na web o preço atual do Bitcoin (BTC) em USD e em BRL. Informe: o preço em cada moeda.',
  'Pesquise na internet quem é o CEO da Acme',
  'procure online a data do próximo feriado',
  'Search the web for the current Bitcoin price in USD and BRL',
  'look up online who won last night',
  'google the release date of the new iPhone',
  'Busca en la web el precio actual del Bitcoin',
  'Investiga en internet la población de Chile',
]

test('wantsLiveData: an explicit "search the web" request in pt/en/es counts, even without a price noun', () => {
  for (const t of EXPLICIT_WEB) assert.equal(wantsLiveData(t), true, t)
  for (const t of ['quanto é 2+2?', 'escreva um poema sobre a web', 'explain what the web is']) assert.equal(wantsLiveData(t), false, t)
})

test('webSearchForTurn: a live ask still registers the search when the cached probe is down (stale or fresh); a plain turn does not', async () => {
  const { webSearchForTurn } = (await import('../web/webSearch/index.ts')) as Loose
  const { markCandidate } = (await import('../web/webSearch/availability.ts')) as Loose
  const env = { WEB_SEARCH_BACKEND: 'auto' }
  const cand = { kind: 'managed-mcp', service: 'system.ai.web_search', implicit: true }
  const email = 'down-a@x.test'
  markCandidate(email, cand, 'down', { code: 'timeout' })
  assert.equal(webSearchForTurn({ token: undefined, email, toolPolicy: {}, modelTools: true, env }).registered, false, 'plain turn: unchanged')
  assert.equal(webSearchForTurn({ token: undefined, email, toolPolicy: {}, modelTools: true, env, liveData: true }).registered, true, 'live ask: offered, the call-time walk reports the failure')
  assert.equal(webSearchForTurn({ token: undefined, email, toolPolicy: { 'web-search': false }, modelTools: true, env, liveData: true }).registered, false, 'policy still wins')
})

test('webFallbackDirective: names web_search, forbids "no web access", only when the tool is offered on a live ask', async () => {
  const { webFallbackDirective } = (await import('../chat/blocks.ts')) as Loose
  assert.equal(webFallbackDirective({ hasWebSearch: false, liveData: true, lang: 'pt' }), null)
  assert.equal(webFallbackDirective({ hasWebSearch: true, liveData: false, lang: 'pt' }), null, 'trivial turns stay small')
  for (const lang of ['pt', 'en', 'es']) {
    const d = webFallbackDirective({ hasWebSearch: true, liveData: true, lang })
    assert.match(d, /web_search/, lang)
    assert.match(d, /python/i, lang)
  }
  assert.match(webFallbackDirective({ hasWebSearch: true, liveData: true, lang: 'pt' }), /NUNCA/)
})

test('negated web-search requests do not make a down backend available', async (t) => {
  const { webSearchForTurn } = (await import('../web/webSearch/index.ts')) as Loose
  const { markCandidate } = (await import('../web/webSearch/availability.ts')) as Loose
  const prompts = [
    'Não pesquise na web; explique o que é HTML sem buscar fontes.',
    'Do not search the web; explain HTML without sources.',
    'No investigues en la web; explica HTML sin fuentes.',
    // the explicit opt-out also wins over a live-data noun
    'Explique o que é o Bitcoin, sem pesquisar.',
    'não busque na web o preço do bitcoin',
    "don't search the web for the bitcoin price",
    'no busques en internet el precio del bitcoin',
    'Explain bitcoin without searching, please',
  ]
  const email = 'negative-web-ask@x.test'
  const candidate = { kind: 'managed-mcp', service: 'system.ai.web_search', implicit: true }
  markCandidate(email, candidate, 'down', { code: 'timeout' })
  for (const prompt of prompts) {
    await t.test(prompt, () => {
      assert.equal(wantsLiveData(prompt), false)
      const decision = webSearchForTurn({ email, toolPolicy: {}, modelTools: true, env: { WEB_SEARCH_BACKEND: 'auto' }, liveData: wantsLiveData(prompt) })
      assert.equal(decision.registered, false)
    })
  }
})

// ---- design-intent-negation (ADR-1): clause-scoped negation, matrix rows 20-33 --------------------------------------------------------------------------------

const NEGATION_MATRIX: [string, boolean][] = [
  ['Busque na web o preço atual do Bitcoin, mas não pesquise Ethereum.', true],
  ['Busque na web o preço atual do Bitcoin em USD, mas não pesquise Ethereum.', true],
  ["Search the web for the Acme CEO, but don't search LinkedIn.", true],
  ['Busca en la web el CEO de Acme, pero no busques en LinkedIn.', true],
  ['Busque na web quem é o CEO da Acme; não pesquise a Wikipedia.', true],
  ['Não deixe de pesquisar na web quem é o CEO da Acme', true],
  ["Don't forget to search the web for the Acme CEO", true],
  ['No olvides buscar en la web quién es el CEO de Acme', true],
  ['Pesquise no Google e consulte a cotação do dólar', true],
  ['Não pesquise na web; me diga o preço do Bitcoin de cabeça.', false],
  ['Busque na web o preço do Bitcoin. Na verdade, não pesquise na web, use o que você sabe.', false],
  ['Qual o preço do Bitcoin? Não precisa pesquisar Ethereum.', false],
  ['oi, tudo bem?', false],
  [EXPLICIT_WEB[0]!, true],
]

test('negation matrix: wantsLiveData, the down-candidate registration and the directive agree on every row', async () => {
  const { webSearchForTurn } = (await import('../web/webSearch/index.ts')) as Loose
  const { markCandidate } = (await import('../web/webSearch/availability.ts')) as Loose
  const { webFallbackDirective } = (await import('../chat/blocks.ts')) as Loose
  const cand = { kind: 'managed-mcp', service: 'system.ai.web_search', implicit: true }
  let n = 0
  for (const [prompt, want] of NEGATION_MATRIX) {
    const email = `neg-matrix-${n++}@x.test`
    markCandidate(email, cand, 'down', { code: 'timeout' })
    const live = wantsLiveData(prompt)
    assert.equal(live, want, prompt)
    assert.equal(webSearchForTurn({ email, toolPolicy: {}, modelTools: true, env: { WEB_SEARCH_BACKEND: 'auto' }, liveData: live }).registered, want, `registered: ${prompt}`)
    assert.equal(!!webFallbackDirective({ hasWebSearch: true, liveData: live, lang: 'pt' }), want, `directive: ${prompt}`)
  }
  assert.equal(shouldClassifyIntent('oi, tudo bem?', [], {}), false, 'a greeting is still never classified')
})

test('negation matrix: a long hostile message is bounded (no catastrophic backtracking)', () => {
  const t0 = Date.now()
  wantsLiveData('não ' + 'a '.repeat(20000) + 'busque')
  wantsLiveData('busque ' + 'x '.repeat(20000) + 'web')
  assert.ok(Date.now() - t0 < 500)
})

// --- merged from scheduleGating.qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('qa', () => {
// QA r1 of #408 (sched-intent): adopted in-tree


const recurringPhrases = [
  'de duas em duas horas, confira o preço do ouro',
  'a cada duas horas, confira o dólar',
  'every two hours check the price',
  'check the stock price every other day',
  'dos veces al día, revisa el precio del oro',
  'cada dos horas, revisa el tipo de cambio',
]

test('common number-word and alternate recurrence phrasings open scheduling in pt/en/es', () => {
  const misses = recurringPhrases
    .map((text: string) => ({ text, gate: shouldClassifyIntent(text, [], {}), schedule: detectCapabilities(text, [], {}).schedule }))
    .filter((result: Loose) => !result.gate || !result.schedule)
  assert.deepEqual(misses, [], `recurrence phrases missed: ${JSON.stringify(misses)}`)
})

test('Spanish weather asks register web search on a cold start', () => {
  const text = '¿Cuál es el pronóstico del tiempo para mañana?'
  const liveData = wantsLiveData(text)
  const decision = webSearchForTurn({
    email: 'qa-spanish-weather-cold-start@invalid.test',
    toolPolicy: {},
    modelTools: true,
    env: { WEB_SEARCH_BACKEND: 'auto' },
    liveData,
  })
  assert.deepEqual({ liveData, registered: decision.registered }, { liveData: true, registered: true })
})
})

// --- merged from scheduleGating.r2.qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('r2.qa', () => {
const recurring = [
  'a cada meia hora, confira o preço do ouro',
  'every half hour, check the stock price',
  'cada media hora, revisa el precio del oro',
  'a cada quinze minutos, verifique o status',
  'every fifteen minutes, check the status',
  'cada quince minutos, revisa el estado',
]

test('natural written-number cadence variants open scheduling in pt/en/es', () => {
  const misses = recurring
    .map((text) => ({ text, gate: shouldClassifyIntent(text, [], {}), schedule: detectCapabilities(text, [], {}).schedule }))
    .filter((result) => !result.gate || !result.schedule)
  assert.deepEqual(misses, [], `recurrence phrasings missed: ${JSON.stringify(misses)}`)
})

test('an informational question about daily reports does not load scheduling', () => {
  const text = 'I have a question about daily reports'
  assert.deepEqual(
    { gate: shouldClassifyIntent(text, [], {}), schedule: detectCapabilities(text, [], {}).schedule },
    { gate: false, schedule: false }
  )
})
})
