// L4: databricksHost() is the one place the workspace origin is derived from DATABRICKS_HOST (egress-relevant: every workspace call is built on it).
// It replaces 11 byte-identical copies (authz, llm, serving, warehouse, imageStore, pool, lakebaseProject, vectorSearch, transcribe, tools/common,
// externalMcp, genie); each input class those copies handled is pinned here.
import test from 'node:test'
import assert from 'node:assert/strict'
import { databricksHost } from './workspaceHost.ts'

test('unset, empty: the empty string (no host is invented)', () => {
  assert.equal(databricksHost({}), '')
  assert.equal(databricksHost({ DATABRICKS_HOST: '' }), '')
})
test('a bare host gets https://', () => {
  assert.equal(databricksHost({ DATABRICKS_HOST: 'adb-1.azuredatabricks.net' }), 'https://adb-1.azuredatabricks.net')
})
test('a value that already starts with http is returned unchanged (https and http), trailing slash and path kept as the old copies did', () => {
  assert.equal(databricksHost({ DATABRICKS_HOST: 'https://w.cloud.databricks.com' }), 'https://w.cloud.databricks.com')
  assert.equal(databricksHost({ DATABRICKS_HOST: 'http://127.0.0.1:9999' }), 'http://127.0.0.1:9999')
  assert.equal(databricksHost({ DATABRICKS_HOST: 'https://w.cloud.databricks.com/' }), 'https://w.cloud.databricks.com/')
})
test('it reads process.env by default', () => {
  const prev = process.env.DATABRICKS_HOST
  try {
    process.env.DATABRICKS_HOST = 'x.example'
    assert.equal(databricksHost(), 'https://x.example')
    delete process.env.DATABRICKS_HOST
    assert.equal(databricksHost(), '')
  } finally {
    if (prev === undefined) delete process.env.DATABRICKS_HOST
    else process.env.DATABRICKS_HOST = prev
  }
})
