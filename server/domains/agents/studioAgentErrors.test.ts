// agents-t4: the user-facing text of a run that did not succeed, in pt, en and es (design-agents §6.10: approval_timeout, approval_cap and
// run_deadline need messages where the routes map run codes to text). A code the catalog does not know falls back to a generic line, never
// to the raw code or to a thrown message.
//
//   node --test server/domains/agents/studioAgentErrors.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

import { RUN_ERROR_CODES, runErrorMessage } from './studioAgentErrors.ts'

const LANGS = ['pt', 'en', 'es'] as const

test('every run code the runner can end with has a distinct non-empty text in the three languages', () => {
  for (const code of ['approval_timeout', 'approval_cap', 'run_deadline', 'run_timeout', 'node_timeout', 'rejected', 'invalid_graph', 'internal_error']) {
    assert.ok(RUN_ERROR_CODES.includes(code), `${code} is in the catalog`)
    const texts = LANGS.map((l) => runErrorMessage(code, l))
    for (const t of texts) assert.ok(t.length > 10 && !t.includes(code), `${code}: ${t}`)
    assert.equal(new Set(texts).size, 3, `${code}: pt, en and es differ`)
  }
})

test('an unknown code or language falls back to the generic line of the language (pt by default)', () => {
  assert.equal(runErrorMessage('some_new_code', 'en'), runErrorMessage('internal_error', 'en'))
  assert.equal(runErrorMessage('approval_cap', 'fr' as never), runErrorMessage('approval_cap', 'pt'))
  assert.equal(runErrorMessage(undefined, 'es'), runErrorMessage('internal_error', 'es'))
})

test('no text names a person, a connection string or an e-mail', () => {
  for (const code of RUN_ERROR_CODES) for (const l of LANGS) assert.ok(!/@|postgres|token|http/i.test(runErrorMessage(code, l)), `${code}/${l}`)
})
