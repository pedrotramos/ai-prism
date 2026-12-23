import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { buildMcpCatalog, searchExternalMcpConnections } from '../../mcp/externalMcp.ts'
import { classifyMcpService } from '../../mcp/mcpCredentials.ts'
import { MANAGED_WEB_SEARCH_SERVICE } from './mcpProviders.ts'
import { createWebSearchEngine } from '../webSearchEngine.ts'
import { markCandidate } from './availability.ts'
import { resetWebSearchForTests, resolveWebSearchBackend, searchWeb, webSearchDeps, webSearchForTurn } from './index.ts'



describe("qa-p6-r1", () => {
  test('the managed web-search service stays absent from MCP search, including a typed-name query', async () => {
    const catalog = buildMcpCatalog([
      { serviceName: MANAGED_WEB_SEARCH_SERVICE, displayName: 'Web Search', description: '', hidden: false },
      { serviceName: 'acme.tools.tavily', displayName: 'Tavily', description: '', hidden: false },
    ], { includeHidden: true })

    const results = await searchExternalMcpConnections(
      'qa-token',
      'qa@example.com',
      MANAGED_WEB_SEARCH_SERVICE,
      50,
      {
        catalog,
        classify: (name) => classifyMcpService(name, { env: {}, metadataToken: null }),
      },
    )

    assert.ok(!results.some((item) => item.connectionName === MANAGED_WEB_SEARCH_SERVICE))
    assert.ok(results.some((item) => item.connectionName === 'acme.tools.tavily'))
  })

  // --- merged from qa-p6-r1-cache-race.test.mjs (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
  describe('qa-p6-r1-cache-race', () => {
  test('an in-flight pre-update engine read cannot repopulate the cache after invalidation', async () => {
    let finishOldRead
    let reads = 0
    const oldRead = new Promise((resolve) => { finishOldRead = resolve })
    const engine = createWebSearchEngine({
      read: () => (++reads === 1 ? oldRead : Promise.resolve('acme.tools.tavily')),
    })

    const staleRequest = engine.current('qa@example.com', 'qa-token')
    engine.invalidate()
    assert.equal(await engine.current('qa@example.com', 'qa-token'), 'acme.tools.tavily')

    finishOldRead('native')
    await staleRequest
    assert.equal(await engine.current('qa@example.com', 'qa-token'), 'acme.tools.tavily')
  })
  })

  // --- merged from qa-p6-r1-engine-routing.test.mjs (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
  describe('qa-p6-r1-engine-routing', () => {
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
  })
})
