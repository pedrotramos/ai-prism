import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeCandidates } from './domains/chat/analysis.ts'
import { extractPrismBlocks } from './domains/chat/blocks.ts'

type Json = any

const candidate: Json = {
  id: 'candidate_1',
  title: 'Pedidos por grupo',
  xLabel: 'data source x',
  yLabel: 'data source y',
  data: {
    points: [
      { x: 1, y: 10, group: 'private-group-a' },
      { x: 2, y: 20, group: 'private-group-b' },
    ],
  },
  descriptors: { shape: 'points', rows: 2, groups: 2 },
}
const fence = (value: Json) => `\`\`\`prism-block\n${JSON.stringify(value)}\n\`\`\``
const blocks = (value: Json, candidates: Json[] = [candidate]) =>
  extractPrismBlocks(fence(value), candidates).blocks

test('series candidate descriptions expose descriptors without category labels or values', () => {
  const desc = describeCandidates([{
    id: 'candidate_1',
    title: 'Pedidos por grupo',
    data: { series: [{ name: 'pedidos', data: [
      { label: 'private-customer-a', value: 987654321 },
      { label: 'private-customer-b', value: 123456789 },
    ] }] },
    descriptors: { shape: 'series', rows: 2, series: 1, labels: 'categorical', signs: 'positive' },
  }])

  assert.match(desc, /2 categorias/)
  assert.doesNotMatch(desc, /private-customer-a|private-customer-b|987654321|123456789/)
})

test('point candidate descriptions expose descriptors without group labels', () => {
  const desc = describeCandidates([candidate])

  assert.match(desc, /2 pontos/)
  assert.doesNotMatch(desc, /private-group-a|private-group-b/)
})

test('a type-neutral candidate ref without a model type is not assigned one by the server', () => {
  const [block] = blocks({ type: 'chart', ref: 'candidate_1' })

  assert.ok(block, 'invalid chart data remains available as the fatal table fallback')
  assert.equal(block.spec.type, 'table')
  assert.equal(block.fatal, true)
})

test('candidate metadata does not synthesize a format the model omitted', () => {
  const [block] = blocks({
    type: 'chart',
    v: 2,
    spec: { type: 'scatter', data: { ref: 'candidate_1' } },
  })

  assert.equal(block.spec.type, 'scatter')
  assert.equal(Object.hasOwn(block.spec, 'format'), false)
})
