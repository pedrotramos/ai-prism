// QA-only contract probes for PR #253. These intentionally fail on the reviewed head.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CHART_FORM_RULES_PT, chooseChartForm, detectExplicitChartRequest } from '../shared/chartForm.ts'
import { DECK_OUTLINE_POLICY } from './deckHtmlPolicy.ts'

test('a negated earlier form does not override the user’s affirmative chart request', () => {
  const explicit = detectExplicitChartRequest('Não use um gráfico de linha; use um gráfico de barras.')
  const decision = chooseChartForm({
    chartType: 'bar',
    series: [{ name: 'Vendas', data: [{ label: 'A', value: 3 }, { label: 'B', value: 2 }, { label: 'C', value: 1 }] }],
    explicit,
    geo: null,
  })
  assert.equal(decision.chartType, 'bar')
})

test('deck outline chart guidance includes the explicit-form preference rule', () => {
  const requestRule = CHART_FORM_RULES_PT.match(/Se o usuário pedir uma forma específica[^\n]*/)?.[0]
  assert.ok(requestRule, 'the canonical prompt rules include the user-form preference clause')
  assert.ok(DECK_OUTLINE_POLICY.includes(requestRule), 'deck outline chart guidance carries the same explicit-form preference')
})
