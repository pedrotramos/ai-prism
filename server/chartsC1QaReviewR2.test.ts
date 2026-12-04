// QA-only contract probe for PR #253, round 2: a preference after a negated form is the request.
import test from 'node:test'
import assert from 'node:assert/strict'
import { detectExplicitChartRequest } from '../shared/chartForm.ts'

const cases: Array<[string, string, string | null]> = [
  ['pt: sem pizza, prefiro barras', 'sem pizza, prefiro barras', 'bar'],
  ['en: not a line chart', 'not a line chart', null],
  ['es: no quiero un gráfico de torta', 'no quiero un gráfico de torta', null],
  ['pt locative: no gráfico de linha mostre...', 'no gráfico de linha mostre o resultado', 'line'],
  ['es contrast: negated line, prefer bars', 'no quiero un gráfico de línea, prefiero barras', 'bar'],
]

test('adversarial negation and contrast clauses preserve the affirmative chart request', () => {
  for (const [label, text, expected] of cases) {
    assert.equal(detectExplicitChartRequest(text)?.kind ?? null, expected, label)
  }
})
