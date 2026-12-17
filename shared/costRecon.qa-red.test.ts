import test from 'node:test'
import assert from 'node:assert/strict'
import { fmtSessionTotal, fmtUsdSolo, monthDecimals, reconcileCosts } from './costRecon.ts'

const displayedMicros = (text: string) => Math.round(Number(text.replace(/[^0-9.]/g, '')) * 1e6)

test('the displayed footers for three tiny turns add up to the displayed chat total', () => {
  const turns = [0.0052, 0.0052, 0.0052]
  const footerTotal = turns.reduce((sum, usd) => sum + displayedMicros(fmtUsdSolo(usd)), 0)
  const chatTotal = displayedMicros(fmtSessionTotal({ usd: turns.reduce((sum, usd) => sum + usd, 0), byKind: { chat: { usd: turns.reduce((sum, usd) => sum + usd, 0) } } }))

  assert.equal(footerTotal, chatTotal, 'the three displayed message footers must equal the displayed chat chip')
})

test('split month buckets keep sub-cent lines addable without changing the month total', () => {
  const buckets = [{ key: 'thisChat', usd: 0.014 }, { key: 'otherChats', usd: 0.001 }]
  const decimals = monthDecimals(buckets)
  const recon = reconcileCosts(buckets, { decimals })

  assert.equal(decimals, 3)
  assert.deepEqual(recon.rows.map((row) => row.text), ['$0.014', '$0.001'])
  assert.equal(recon.total.text, '$0.015')
})
