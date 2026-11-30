// Every string the Artifacts tab shows exists in the three catalogs (ui-polish-r3 SH3: en, pt-BR, es), and nothing says "for a customer".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { en, es, pt } from '../../lib/locales/index.ts'

const KEYS = [
  'artifacts.nav', 'artifacts.title', 'artifacts.intro', 'artifacts.back',
  'artifacts.scope.label', 'artifacts.scope.mine', 'artifacts.scope.projects',
  'artifacts.kind.label', 'artifacts.kind.all', 'artifacts.kind.deck', 'artifacts.kind.spreadsheet', 'artifacts.kind.document', 'artifacts.kind.image',
  'artifacts.search.label', 'artifacts.search.placeholder',
  'artifacts.loading', 'artifacts.loadMore', 'artifacts.loadingMore', 'artifacts.count',
  'artifacts.empty', 'artifacts.emptyHint', 'artifacts.emptyFiltered', 'artifacts.emptyProjects', 'artifacts.newChat',
  'artifacts.open', 'artifacts.openAria', 'artifacts.delete', 'artifacts.deleteAria',
  'artifacts.confirm.title', 'artifacts.confirm.body', 'artifacts.confirm.cancel', 'artifacts.confirm.ok', 'artifacts.deleting', 'artifacts.deleted',
  'artifacts.by', 'artifacts.editedBy', 'artifacts.readOnly', 'artifacts.inProject', 'artifacts.untitled',
  'artifacts.error.list', 'artifacts.error.delete', 'artifacts.error.network', 'artifacts.error.notOwner', 'artifacts.error.gone', 'artifacts.retry',
]

test('every Artifacts-tab key is present and non-empty in en, pt and es', () => {
  for (const [name, cat] of [['en', en], ['pt', pt], ['es', es]] as const) {
    for (const k of KEYS) assert.ok(typeof cat[k] === 'string' && cat[k].trim() !== '', `${name}: ${k}`)
  }
})

test('the three languages are really translated: no key repeats the English copy (labels that are the same word may)', () => {
  const same = KEYS.filter((k) => pt[k] === en[k] && es[k] === en[k] && en[k]!.length > 12)
  assert.deepEqual(same, [])
})

test('placeholders agree across languages', () => {
  const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')
  for (const k of KEYS) assert.equal(vars(pt[k]!), vars(en[k]!), `pt ${k}`), assert.equal(vars(es[k]!), vars(en[k]!), `es ${k}`)
})

test('no copy says "for a customer" (deployers run the app in their own workspace)', () => {
  for (const cat of [en, pt, es]) for (const k of KEYS) assert.doesNotMatch(cat[k]!, /for a customer|para um cliente|para un cliente/i, k)
})
