import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { askGenieOne } from './genie.ts'
import { askGenieSeeded } from './genieSeed.ts'

async function startGenieOneFixture() {
  const state: { questions: string[] } = { questions: [] }
  const httpServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', async () => {
      let parsed
      try {
        parsed = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
      } catch {
        parsed = undefined
      }
      const server = new McpServer({ name: 'genie-one-fixture', version: '1.0.0' })
      server.registerTool(
        'genie_ask',
        { inputSchema: { question: z.string(), conversation_id: z.string().optional() } },
        async ({ question }) => {
          state.questions.push(question)
          if (state.questions.length === 1) {
            return {
              content: [{ type: 'text', text: 'Genie rejected the seeded question' }],
              structuredContent: {
                status: 'FAILED',
                conversation_id: 'rejected-conversation',
                error: { type: 'EXCEEDED_MAX_TOKEN_LENGTH_EXCEPTION', error: 'context too large' },
              },
            }
          }
          return {
            content: [{ type: 'text', text: 'fallback answer' }],
            structuredContent: { status: 'COMPLETED', conversation_id: 'plain-conversation' },
          }
        }
      )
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
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen({ port: 0, host: '127.0.0.1' }, resolve)
  })
  const address = httpServer.address() as AddressInfo
  return {
    state,
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => {
      httpServer.closeAllConnections?.()
      httpServer.close(resolve)
    }),
  }
}

test('Genie One retries an async size rejection once without the seed', async () => {
  const fixture = await startGenieOneFixture()
  const previousHost = process.env.DATABRICKS_HOST
  const previousUrl = process.env.GENIE_ONE_MCP_URL
  process.env.DATABRICKS_HOST = fixture.origin
  delete process.env.GENIE_ONE_MCP_URL
  try {
    const result = await askGenieSeeded({
      email: 'viewer@test.invalid',
      token: 'fixture-token',
      sessionId: '10',
      spaceId: 'genie-one',
      question: 'Q?',
      existingConvId: null,
      seedDeps: {
        env: {},
        hasPriorGenieUse: async () => true,
        loadThread: async () => [
          { id: '1', role: 'user', content: 'Prior scope', sent_by: 'viewer@test.invalid' },
          { id: '2', role: 'assistant', content: 'Prior answer', sent_by: 'viewer@test.invalid' },
          { id: '3', role: 'user', content: 'Current question', sent_by: 'viewer@test.invalid' },
        ],
        listCompactions: async () => [],
        complete: async () => ({ text: 'Earlier scope' }),
      },
      ask: (question) => askGenieOne('fixture-token', question),
    })

    assert.equal(fixture.state.questions.length, 2, 'one seeded attempt and one plain retry')
    assert.equal(fixture.state.questions[1], 'Q?')
    assert.equal(result.seed?.source, 'rejected')
    assert.equal(result.value.resultText, 'fallback answer')
  } finally {
    if (previousHost === undefined) delete process.env.DATABRICKS_HOST
    else process.env.DATABRICKS_HOST = previousHost
    if (previousUrl === undefined) delete process.env.GENIE_ONE_MCP_URL
    else process.env.GENIE_ONE_MCP_URL = previousUrl
    await fixture.close()
  }
})

test('simultaneous first callers with no conversation row seed only once', async () => {
  let auxiliaryCalls = 0
  const questions: string[] = []
  const seedDeps = {
    env: {},
    hasPriorGenieUse: async () => true,
    loadThread: async () => [
      { id: '1', role: 'user', content: 'Prior scope', sent_by: 'viewer@test.invalid' },
      { id: '2', role: 'assistant', content: 'Prior answer', sent_by: 'viewer@test.invalid' },
      { id: '3', role: 'user', content: 'Current question', sent_by: 'viewer@test.invalid' },
    ],
    listCompactions: async () => [],
    complete: async () => (auxiliaryCalls++, { text: 'Earlier scope' }),
  }
  const options = {
    email: 'viewer@test.invalid',
    token: 'fixture-token',
    sessionId: '10',
    spaceId: 'genie-one',
    question: 'Q?',
    existingConvId: null,
    seedDeps,
    ask: async (question: string) => (questions.push(question), 'answer'),
  }

  await Promise.all([askGenieSeeded(options), askGenieSeeded(options)])

  assert.equal(auxiliaryCalls, 1, 'the first caller reserves the session/space/user seed')
  assert.equal(questions.filter((question) => question.startsWith('Contexto da conversa')).length, 1)
})
