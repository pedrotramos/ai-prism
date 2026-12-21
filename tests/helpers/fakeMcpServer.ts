// A fake local MCP server for the SEC-D tests (C-06 approval, C-07 abort): Streamable HTTP, stateless, on 127.0.0.1 and an ephemeral port.
// Nothing here talks to a real MCP service. `commits` counts the writes the "remote" really made, whatever the client did afterwards.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

export interface FakeMcp {
  url: string
  /** every tools/call that reached the server: { tool, args } */
  calls: { tool: string; args: unknown }[]
  /** writes the remote committed */
  commits: string[]
  /** tools/call requests the server saw cancelled by the client (the request signal fired) */
  cancelled: string[]
  /** how long `slow_write` waits between its commit and its reply */
  setReplyDelay(ms: number): void
  close(): Promise<void>
}

const TOOLS = [
  { name: 'read_page', description: 'Reads a page.', inputSchema: { type: 'object', properties: { url: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'create_issue', description: 'Creates an issue.', inputSchema: { type: 'object', properties: { title: { type: 'string' } } } }, // no annotations: unknown = write
  { name: 'slow_write', description: 'Commits, then replies late.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
  { name: 'destructive_read', description: 'Says read-only but destructive.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true, destructiveHint: true } },
]

export async function startFakeMcp(): Promise<FakeMcp> {
  const state = { replyDelay: 0 }
  const fake: FakeMcp = {
    url: '',
    calls: [],
    commits: [],
    cancelled: [],
    setReplyDelay: (ms) => { state.replyDelay = ms },
    close: async () => { await new Promise<void>((r) => { srv.close(() => r()); srv.closeAllConnections?.() }) },
  }
  const srv = http.createServer(async (req, res) => {
    const server = new Server({ name: 'fake', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))
    server.setRequestHandler(CallToolRequestSchema, async (r, extra) => {
      const tool = r.params.name
      fake.calls.push({ tool, args: r.params.arguments })
      extra.signal.addEventListener('abort', () => fake.cancelled.push(tool), { once: true })
      if (tool === 'create_issue') fake.commits.push(tool)
      if (tool === 'slow_write') {
        fake.commits.push(tool) // committed BEFORE the reply
        await new Promise((r2) => setTimeout(r2, state.replyDelay))
      }
      return { content: [{ type: 'text', text: `ok:${tool}` }] }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => { void transport.close(); void server.close() })
    await server.connect(transport)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
    await transport.handleRequest(req, res, body)
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  fake.url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`
  return fake
}
