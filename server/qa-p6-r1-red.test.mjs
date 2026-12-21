import test from 'node:test'
import assert from 'node:assert/strict'
import { buildMcpCatalog, searchExternalMcpConnections } from './domains/mcp/externalMcp.ts'
import { classifyMcpService } from './domains/mcp/mcpCredentials.ts'
import { MANAGED_WEB_SEARCH_SERVICE } from './domains/web/webSearch/mcpProviders.ts'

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
