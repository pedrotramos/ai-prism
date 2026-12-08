// A fake Genie One MCP service for tests: genie_ask answers COMPLETED at once with the given text and structuredContent.
// The shapes mirror the two sanitized live probes (A30-2). Nothing here is real data.
import http from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'

/** @param {{ text: string, state: Record<string, unknown> }} answer */
export async function startGenieOneFixture(answer) {
  const httpServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      let parsed
      try {
        parsed = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
      } catch {
        parsed = undefined
      }
      const server = new McpServer({ name: 'genie-one-fixture', version: '1.0.0' })
      server.registerTool('genie_ask', { inputSchema: { question: z.string(), conversation_id: z.string().optional() } }, async () => ({
        content: [{ type: 'text', text: answer.text }],
        structuredContent: { status: 'COMPLETED', ...answer.state },
      }))
      server.registerTool('genie_get_query_result', { inputSchema: { conversation_id: z.string(), response_id: z.string().optional(), item_id: z.string(), limit: z.number().optional() } }, async () => ({
        content: [{ type: 'text', text: '' }],
        structuredContent: { columns: [], ready: true, statement_state: 'SUCCEEDED' },
      }))
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.on('close', () => {
        transport.close().catch(() => {})
        server.close().catch(() => {})
      })
      try {
        await server.connect(transport)
        await transport.handleRequest(req, res, parsed)
      } catch {
        if (!res.headersSent) res.writeHead(500).end()
      }
    })
  })
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen({ port: 0, host: '127.0.0.1' }, resolve)
  })
  const { port } = httpServer.address()
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      httpServer.closeAllConnections?.()
      httpServer.close(resolve)
    }),
  }
}
