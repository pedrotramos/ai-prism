import test from 'node:test'
import assert from 'node:assert/strict'
import { chatDecimals, fmtSessionTotal, monthDecimals, reconcileCosts, reconcileFooters } from './costRecon.ts'

// a '<$0.01' footer is a sub-cent amount carried by no unit of the table: it counts as zero
const displayedMicros = (text: string) => text.startsWith('<') ? 0 : Math.round(Number(text.replace(/[^0-9.]/g, '')) * 1e6)

// r2, by decision of the requester: this test encoded per-footer rounding (fmtUsdSolo, one footer at a time), the very defect being fixed. Same scenario,
// now through reconcileFooters: the chat's footers are ONE table at the chat's precision, so the displayed footers sum to the displayed chat total.
test('the displayed footers for three tiny turns add up to the displayed chat total', () => {
  const turns = [0.0052, 0.0052, 0.0052]
  const total = turns.reduce((sum, usd) => sum + usd, 0)
  const chat = { usd: total, byKind: { chat: { usd: total } }, minFooterUsd: 0.0052 } // the chat's table also covers its smallest footer
  const chatTotal = displayedMicros(fmtSessionTotal(chat))
  const footers = reconcileFooters(turns.map((usd, id) => ({ id, usd })), { decimals: chatDecimals(chat.byKind, chat.minFooterUsd) })
  const footerTotal = turns.reduce((sum, _usd, id) => sum + displayedMicros(footers.get(id)!), 0)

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
