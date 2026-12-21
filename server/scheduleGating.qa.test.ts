import test from 'node:test'
import assert from 'node:assert/strict'

type Loose = any
process.env.DATABRICKS_HOST = 'https://gateway.invalid'
// QA r1 of #408 (sched-intent): adopted in-tree

const { detectCapabilities, shouldClassifyIntent, wantsLiveData } = (await import('./domains/chat/blocks.ts')) as Loose
const { webSearchForTurn } = (await import('./domains/web/webSearch/index.ts')) as Loose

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
