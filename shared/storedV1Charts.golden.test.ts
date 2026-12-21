// Golden: the 8 v1 chart kinds as stored assistant messages (tests/fixtures/storedV1ChartMessages.json) still render. Each stored block goes
// through upgradeChartBlock into a valid spec v2 (the one ECharts draws) with no validation issue; readChartSpec in the client does the same.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CHART_KINDS } from './chartValue.ts'
import { upgradeChartBlock } from './chartSpecUpgrade.ts'
import { validateChartSpec } from './chartSpecValidate.ts'
import { isDrawableType } from './chart/support.ts'

type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any
const stored: Loose[] = JSON.parse(readFileSync(new URL('../tests/fixtures/storedV1ChartMessages.json', import.meta.url), 'utf8'))

test('the fixture holds one stored assistant message per v1 kind', () => {
  assert.deepEqual(stored.map((m) => m.kind).sort(), [...CHART_KINDS].sort())
  for (const m of stored) {
    assert.equal(m.role, 'assistant')
    assert.equal(m.blocks[0].chartType, m.kind)
    assert.equal(m.blocks[0].v, undefined, 'a v1 block carries no version')
  }
})

for (const kind of CHART_KINDS) {
  test(`stored v1 ${kind}: upgrades to a valid spec v2 that ECharts can draw`, () => {
    const m = stored.find((x) => x.kind === kind)
    const up = upgradeChartBlock(JSON.parse(JSON.stringify(m.blocks[0])))
    assert.ok(up, 'upgraded')
    assert.equal(up.v, 2)
    const r = validateChartSpec(JSON.parse(JSON.stringify(up)), { locale: 'pt-BR' })
    assert.equal(r.fatal, false)
    assert.deepEqual(r.issues, [])
    assert.ok(r.spec && isDrawableType(r.spec.type), `${r.spec?.type} is drawn by ECharts`)
  })
}
