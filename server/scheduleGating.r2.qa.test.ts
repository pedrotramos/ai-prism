import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABRICKS_HOST = 'https://gateway.invalid'
const { detectCapabilities, shouldClassifyIntent } = await import('./domains/chat/blocks.ts')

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
