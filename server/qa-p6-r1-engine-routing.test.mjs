import test from 'node:test'
import assert from 'node:assert/strict'
import { createWebSearchEngine } from './domains/web/webSearchEngine.ts'
import { markCandidate } from './domains/web/webSearch/availability.ts'
import { resetWebSearchForTests, resolveWebSearchBackend, searchWeb, webSearchDeps, webSearchForTurn } from './domains/web/webSearch/index.ts'

test('a selected engine routes turn search listing and tool call to its MCP service only', async () => {
  resetWebSearchForTests()
  const services = []
  const engine = createWebSearchEngine({ read: async () => 'acme.tools.tavily' })
  const email = 'qa@example.com'
  const token = 'qa-token'
  const env = await engine.env(email, token, {})
  const serviceOf = (url) => String(url).split('/ai-gateway/mcp-services/').at(-1)

  webSearchDeps.listServer = async (url) => {
    services.push(['list', serviceOf(url)])
    return {
      tools: [{
        name: 'tavily_search',
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, max_results: { type: 'integer' } }, required: ['query'] },
      }],
    }
  }
  webSearchDeps.callTool = async (url, _token, name, args) => {
    services.push(['call', serviceOf(url), name, args])
    return { text: 'Search result https://example.test/result', structuredContent: null }
  }

  try {
    const candidate = resolveWebSearchBackend(env).chain[0]
    markCandidate(email, candidate, 'up')
    assert.equal(webSearchForTurn({ token, email, env }).registered, true)
    const result = await searchWeb('rate changes', { token, email, env })

    assert.equal(result.kind, 'answer')
    assert.deepEqual(services, [
      ['list', 'acme.tools.tavily'],
      ['call', 'acme.tools.tavily', 'tavily_search', { query: 'rate changes', max_results: 5 }],
    ])
  } finally {
    resetWebSearchForTests()
  }
})
