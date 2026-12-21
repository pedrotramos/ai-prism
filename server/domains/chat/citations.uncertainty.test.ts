// C3: the uncertainty paragraph of the citation policy: gated like the citations (data turns only), stable, short, kill-switched.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSourceRegistry, citationPolicy, UNCERTAINTY_POLICY } from './citations.ts'

const withEnv = (v: string | undefined, fn: () => void) => {
  const prev = process.env.CITATIONS
  if (v === undefined) delete process.env.CITATIONS
  else process.env.CITATIONS = v
  try {
    fn()
  } finally {
    if (prev === undefined) delete process.env.CITATIONS
    else process.env.CITATIONS = prev
  }
}

test('the policy of a data turn carries the uncertainty paragraph with the four conditions and the never-mark rule', () => {
  withEnv(undefined, () => {
    const p = citationPolicy(createSourceRegistry([]), { dataTools: true })
    assert.ok(p.includes(UNCERTAINTY_POLICY))
    for (const needle of ['[[?u1|', '(a)', '(b)', '(c)', '(d)', 'nunca se marca', 'prism-block', '"type":"uncertainty"', 'low|medium', 'AAAA-MM-DD']) assert.ok(UNCERTAINTY_POLICY.includes(needle), needle)
  })
})

test('no source can exist → no policy at all (so no uncertainty text on a trivial turn)', () => {
  withEnv(undefined, () => {
    assert.equal(citationPolicy(createSourceRegistry([]), { dataTools: false }), '')
  })
})

test('stable across turns (prompt caching) and within a length budget (~90 tokens)', () => {
  withEnv(undefined, () => {
    const a = citationPolicy(createSourceRegistry([]), { dataTools: true })
    const b = citationPolicy(createSourceRegistry([]), { dataTools: true })
    assert.equal(a, b)
    assert.ok(UNCERTAINTY_POLICY.length <= 560, `paragraph is ${UNCERTAINTY_POLICY.length} chars`)
    assert.ok(a.length <= 1400, `whole policy is ${a.length} chars`)
    assert.ok(a.indexOf('Citações:') < a.indexOf(UNCERTAINTY_POLICY), 'citations first, uncertainty after')
  })
})

test('an attachment-only turn also gets it, the attachment list stays last', () => {
  withEnv(undefined, () => {
    const p = citationPolicy(createSourceRegistry(['a.pdf']), { dataTools: false })
    assert.ok(p.includes(UNCERTAINTY_POLICY))
    assert.ok(p.trimEnd().endsWith('S1 = a.pdf'))
  })
})

test('CITATIONS=off → no uncertainty policy', () => {
  for (const v of ['off', '0', 'false']) {
    withEnv(v, () => {
      const p = citationPolicy(createSourceRegistry(['a.pdf']), { dataTools: true })
      assert.equal(p, '')
      assert.ok(!p.includes('[[?u1|'))
    })
  }
})
