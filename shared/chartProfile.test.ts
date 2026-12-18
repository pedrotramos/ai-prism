// classifyLabels (cherry-picked from #253 / kilobrain/v2-scope/charts-c1): label profiling used as FACTS for the model, never as a decision.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyLabels } from './chartProfile.ts'

// the time series ---------------------------------------------------------------------------------------------------
test('months in pt, en and es; quarters; 1T24; years; ISO dates are temporal', () => {
  const temporal = [
    ['jan/24', 'fev/24', 'mar/24'],
    ['janeiro 2024', 'fevereiro 2024', 'março 2024'],
    ['Jan 2024', 'Feb 2024', 'Mar 2024'],
    ['enero 2024', 'febrero 2024', 'marzo 2024'],
    ['Q1 2024', 'Q2 2024', 'Q3 2024'],
    ['2024-Q1', '2024-Q2', '2024-Q3'],
    ['1T24', '2T24', '3T24'],
    ['T1/2024', 'T2/2024', 'T3/2024'],
    ['S1/2023', 'S2/2023', 'S1/2024'],
    ['2021', '2022', '2023', '2024'],
    ['2024-01', '2024-02', '2024-03'],
    ['01/2024', '02/2024', '03/2024'],
    ['2024-01-05', '2024-01-06', '2024-01-07'],
    ['2024-01-05T10:00:00Z', '2024-01-06T10:00:00Z', '2024-01-07T10:00:00Z'],
  ]
  for (const labels of temporal) assert.equal(classifyLabels(labels).kind, 'temporal', labels.join(','))
})

test('temporal order: unsorted months get a chronological rank', () => {
  const c = classifyLabels(['mar/24', 'jan/24', 'fev/24'])
  assert.equal(c.kind, 'temporal')
  assert.deepEqual(c.order, [2, 0, 1])
  const q = classifyLabels(['Q3 2024', 'Q1 2024', 'Q2 2024'])
  assert.deepEqual(q.order, [2, 0, 1])
})

test('weekdays are ordinal, with their calendar order', () => {
  const c = classifyLabels(['quarta', 'segunda', 'terça'])
  assert.equal(c.kind, 'ordinal')
  assert.deepEqual(c.order, [2, 0, 1])
  assert.equal(classifyLabels(['Monday', 'Tuesday', 'Friday']).kind, 'ordinal')
  assert.equal(classifyLabels(['lunes', 'martes', 'jueves']).kind, 'ordinal')
})

test('ranges and Likert scales are ordinal; team names and store names are categorical', () => {
  assert.equal(classifyLabels(['0-10', '10-20', '20-30']).kind, 'ordinal')
  assert.equal(classifyLabels(['18-24 anos', '25-34 anos', '35-44 anos']).kind, 'ordinal')
  assert.equal(classifyLabels(['Discordo totalmente', 'Discordo', 'Neutro', 'Concordo', 'Concordo totalmente']).kind, 'ordinal')
  assert.equal(classifyLabels(['Palmeiras', 'Flamengo', 'Bahia']).kind, 'categorical')
  assert.equal(classifyLabels(['Loja 2024', 'Loja Centro', 'Loja Sul']).kind, 'categorical')
})

test('classification needs 80% of the labels to parse', () => {
  assert.equal(classifyLabels(['jan/24', 'fev/24', 'mar/24', 'abr/24', 'Total']).kind, 'temporal', '4 of 5 = 80%')
  assert.equal(classifyLabels(['jan/24', 'fev/24', 'mar/24', 'Total', 'Outros']).kind, 'categorical', '3 of 5 = 60%')
})

test('"2024" as a store name next to non-years stays categorical', () => {
  assert.equal(classifyLabels(['2024', 'Matriz', 'Filial']).kind, 'categorical')
})

test('ordinal ranges are ranked by their natural order, not by the order given', () => {
  const c = classifyLabels(['18-24 anos', '0-17 anos', '35+ anos', '25-34 anos'])
  assert.equal(c.kind, 'ordinal')
  assert.deepEqual(c.order, [1, 0, 3, 2])
})

test('no labels is categorical, with no order', () => {
  assert.deepEqual(classifyLabels([]), { kind: 'categorical' })
})
