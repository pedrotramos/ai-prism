// SH1 (D84): summarizeDataSources(messages) → DataSource[]: what data a chat holds, for the "move to project" disclosure.
// Read from chat_messages.sources first; a message without sources falls back to the names of its tool calls.
//
//   node --test server/dataSources.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { summarizeDataSources } from './dataSources.ts'
import type { DataSource } from './dataSources.ts'

const src = (kind: string, title: string, extra: Record<string, unknown> = {}) => ({ id: `${kind}-${title}`, n: 1, toolCallId: 't', kind, title, ...extra })

test('an empty chat has no data sources', () => {
  assert.deepEqual(summarizeDataSources([]), [])
  assert.deepEqual(summarizeDataSources([{ sources: null, tool_calls: null }]), [])
})

test('sources: UC tables and Genie spaces are OBO data; web and attachments are not', () => {
  const out = summarizeDataSources([
    {
      sources: [
        src('uc-table', 'vendas', { fullName: 'main.sales.vendas', rows: 120 }),
        src('genie', 'Vendas'),
        src('web', 'example.com', { url: 'https://example.com' }),
        src('file', 'plano.pdf'),
      ],
    },
  ])
  const by = Object.fromEntries(out.map((d) => [d.kind, d])) as Record<string, DataSource>
  assert.equal(by['uc-table']!.obo, true)
  assert.equal(by['uc-table']!.label, 'main.sales.vendas')
  assert.equal(by.genie!.obo, true)
  assert.equal(by.web!.obo, false)
  assert.equal(by.file!.obo, false)
  // OBO data first
  assert.equal(out[0]!.obo, true)
  assert.equal(out.at(-1)!.obo, false)
})

test('sources: the same source in several messages is one entry with a count', () => {
  const s = src('uc-table', 'vendas', { fullName: 'main.sales.vendas' })
  const out = summarizeDataSources([{ sources: [s] }, { sources: [s] }, { sources: [{ ...s, id: 'other' }] }])
  assert.equal(out.length, 1)
  assert.equal(out[0]!.count, 3)
})

test('tool calls are the fallback for a message with no sources', () => {
  const out = summarizeDataSources([
    { sources: null, tool_calls: [{ name: 'genie__01ef', label: 'Vendas' }, { name: 'ask_genie_one' }, { name: 'vs__main_idx' }, { name: 'mcp_acme__search' }, { name: 'uc__main__sales__fn' }] },
  ])
  assert.deepEqual(out.map((d) => d.kind).sort(), ['genie', 'genie-one', 'mcp', 'uc-function', 'vector-search'])
  assert.ok(out.every((d) => d.obo === true))
})

test('tool calls that fetch no governed data (web, python, artifacts) are not data sources', () => {
  const out = summarizeDataSources([{ tool_calls: [{ name: 'web_search' }, { name: 'web_fetch' }, { name: 'run_python' }, { name: 'create_deck' }] }])
  assert.deepEqual(out, [])
})

test('a message with sources does not also count its tool calls (no double count)', () => {
  const out = summarizeDataSources([{ sources: [src('genie', 'Vendas')], tool_calls: [{ name: 'genie__01ef', label: 'Vendas' }] }])
  assert.equal(out.length, 1)
  assert.equal(out[0]!.count, 1)
})

test('never carries rows, arguments or results', () => {
  const out = summarizeDataSources([
    { sources: [src('uc-table', 'vendas', { fullName: 'main.sales.vendas', rows: 5, explorerUrl: 'https://x/explore' })], tool_calls: [{ name: 'genie__x' }] },
  ])
  assert.ok(!JSON.stringify(out).includes('SEGREDO'), 'a payload is not even a field of the input type')
  assert.ok(!JSON.stringify(out).includes('explore'))
})
