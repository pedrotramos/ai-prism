import { test } from 'node:test'
import assert from 'node:assert/strict'
import { genieOneUrl, GENIE_ONE_MCP_SERVICE } from './genie.ts'

const HOST = 'https://ws.example.com'

test('genieOneUrl: defaults to the UC AI Gateway MCP service, with ?o= when the workspace id is known', () => {
  assert.equal(GENIE_ONE_MCP_SERVICE, 'system.ai.genie_one_mcp')
  const env = { DATABRICKS_HOST: HOST, DATABRICKS_WORKSPACE_ID: '1234567890' }
  assert.equal(genieOneUrl(env), `${HOST}/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=1234567890`)
})

test('genieOneUrl: without a numeric workspace id the gateway URL has no ?o=', () => {
  assert.equal(
    genieOneUrl({ DATABRICKS_HOST: HOST, DATABRICKS_WORKSPACE_ID: 'abc' }),
    `${HOST}/ai-gateway/mcp-services/system.ai.genie_one_mcp`
  )
})

test('genieOneUrl: GENIE_ONE_MCP_URL replaces the whole URL (e.g. the Beta endpoint until 2026-11-30)', () => {
  const beta = `${HOST}/api/2.0/mcp/genie`
  assert.equal(genieOneUrl({ DATABRICKS_HOST: HOST, GENIE_ONE_MCP_URL: ` ${beta} ` }), beta)
  assert.equal(genieOneUrl({ DATABRICKS_HOST: HOST, GENIE_ONE_MCP_URL: '   ' }), `${HOST}/ai-gateway/mcp-services/system.ai.genie_one_mcp`)
})

test('Genie One: a terminal FAILED is an error, never a result; a size type is kept as errorType, any other failure has none', async () => {
  const { assertGenieOneNotFailed, genieOneError } = await import('./genie.ts')
  type E = Error & { errorType?: string }
  assert.throws(
    () => assertGenieOneNotFailed({ status: 'FAILED', conversation_id: 'c', error: { type: 'EXCEEDED_MAX_TOKEN_LENGTH_EXCEPTION' } }, 'x'),
    (e: E) => e.errorType === 'EXCEEDED_MAX_TOKEN_LENGTH_EXCEPTION' && /FAILED/.test(e.message)
  )
  assert.throws(
    () => assertGenieOneNotFailed({ status: 'FAILED', conversation_id: 'c' }, 'warehouse offline'),
    (e: E) => e.errorType === undefined && /FAILED/.test(e.message)
  )
  assert.throws(() => assertGenieOneNotFailed({ status: 'CANCELLED', conversation_id: 'c' }, ''), /CANCELLED/)
  assert.doesNotThrow(() => assertGenieOneNotFailed({ status: 'COMPLETED', conversation_id: 'c' }, ''))
  assert.doesNotThrow(() => assertGenieOneNotFailed({ status: 'in_progress', conversation_id: 'c' }, ''))
  // the MCP layer flattens an error to text: the type is read from it
  assert.equal((genieOneError('x', 'ERROR: CONTEXT_EXCEEDED_EXCEPTION: too big') as E).errorType, 'CONTEXT_EXCEEDED_EXCEPTION')
  assert.equal((genieOneError('x', 'ERROR: LOCAL_CONTEXT_EXCEEDED_EXCEPTION') as E).errorType, 'LOCAL_CONTEXT_EXCEEDED_EXCEPTION')
  assert.equal((genieOneError('x', 'ERROR: connection refused') as E).errorType, undefined)
})
