// Source kinds the UI draws (item 30, A30-3): the label keys, the icon family, the knowledge count and the links.
// Expected values are written by hand from design-sources-attachments §A.4 / §A.11.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { kindMeta, sourceCount, sourceLinks, type ClientSource } from './citationMarks.ts'
import catalog from '../../lib/locales/index.ts'

const NEW_KINDS = ['uc-view', 'uc-metric-view', 'genie-agent', 'genie-thread', 'knowledge'] as const
const src = (kind: string, extra: Partial<ClientSource> = {}): ClientSource => ({ id: 'S1', n: 1, kind: kind as ClientSource['kind'], title: 't', ...extra })

test('each new kind has its own label, short label and icon in pt, en and es', () => {
  const icons = new Set<string>()
  for (const k of NEW_KINDS) {
    const m = kindMeta(k)
    assert.notEqual(m.icon, 'unknown', k)
    icons.add(m.icon)
    for (const lang of ['pt', 'en', 'es']) {
      const c = (catalog as Record<string, Record<string, string>>)[lang] as Record<string, string>
      assert.ok(c[m.full], `${lang} ${m.full}`)
      assert.ok(c[m.short], `${lang} ${m.short}`)
    }
  }
  assert.equal(icons.size, NEW_KINDS.length, 'one distinct icon per new kind')
})

test('the old kinds keep their keys', () => {
  assert.equal(kindMeta('uc-table').full, 'message.sourceKind.ucTable')
  assert.equal(kindMeta('genie').short, 'message.sourceKindShort.genie')
  assert.equal(kindMeta('web').icon, 'web')
})

test('an unknown kind renders neutral: its own key and icon, never the "external tool" label', () => {
  const m = kindMeta('quantum-ledger')
  assert.equal(m.icon, 'unknown')
  assert.equal(m.full, 'message.source.kind.unknown')
  assert.equal(m.short, 'message.source.kind.unknownShort')
  assert.notEqual(m.full, kindMeta('mcp').full)
  assert.equal(kindMeta('constructor').icon, 'unknown')
  assert.equal(kindMeta(undefined as unknown as string).icon, 'unknown')
})

test('only knowledge shows a count, an integer 1..99', () => {
  assert.equal(sourceCount(src('knowledge', { count: 4 })), 4)
  assert.equal(sourceCount(src('knowledge', { count: 99 })), 99)
  for (const bad of [0, 100, 2.5, -1, NaN, '3' as unknown as number]) assert.equal(sourceCount(src('knowledge', { count: bad })), null)
  assert.equal(sourceCount(src('knowledge')), null)
  assert.equal(sourceCount(src('genie-agent', { count: 3 })), null)
})

test('"Open in Databricks" only when a safe link exists', () => {
  assert.deepEqual(sourceLinks(src('genie-agent')), [])
  assert.deepEqual(sourceLinks(src('knowledge')), [])
  assert.deepEqual(sourceLinks(src('genie-agent', { url: 'javascript:alert(1)' })), [])
  assert.deepEqual(sourceLinks(src('uc-view', { explorerUrl: 'data:text/html,x' })), [])
  assert.deepEqual(sourceLinks(src('genie-agent', { explorerUrl: 'http://w.cloud.databricks.com/genie/rooms/abc' })), [])
  assert.deepEqual(sourceLinks(src('uc-view', { explorerUrl: 'http://w.cloud.databricks.com/explore/data/c/s/v' })), [])
  assert.deepEqual(sourceLinks(src('genie-thread', { url: 'http://w.cloud.databricks.com/one/chat/threads/abc' })), [])
  assert.deepEqual(sourceLinks(src('genie-agent', { url: 'https://w.cloud.databricks.com/genie/rooms/abc' })), [
    { href: 'https://w.cloud.databricks.com/genie/rooms/abc', labelKey: 'message.source.openDatabricks' },
  ])
  assert.deepEqual(sourceLinks(src('uc-metric-view', { explorerUrl: 'https://w.cloud.databricks.com/explore/data/c/s/m' })), [
    { href: 'https://w.cloud.databricks.com/explore/data/c/s/m', labelKey: 'message.source.openDatabricks' },
  ])
})

test('the old kinds keep their link labels', () => {
  assert.deepEqual(sourceLinks(src('uc-table', { explorerUrl: 'https://w.x/e' })), [{ href: 'https://w.x/e', labelKey: 'message.source.openExplorer' }])
  assert.deepEqual(sourceLinks(src('web', { url: 'https://example.com/a' })), [{ href: 'https://example.com/a', labelKey: 'message.source.openPage' }])
})
