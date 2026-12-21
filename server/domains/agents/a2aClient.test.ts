// The A2A 1.0 client (design-agents §4.4 K2, §6.4, T10), driven against the loopback stub of tests/helpers/a2aStub.mjs through the REAL a2aGuard.
// Nothing here touches the network. What is pinned:
//   - the card is fetched with NO credential; a card cannot steer the credential to another host;
//   - JSON-RPC framing of SendMessage / SendStreamingMessage / GetTask / CancelTask, SSE and polling, the contextId continuing a conversation;
//   - CancelTask on abort (Stop);
//   - every guard code (no_token, blocked_url, invalid_card, unsupported_auth, auth_required, no_access, unavailable, timeout, canceled) reached
//     through the stub; oauth_disabled / oauth_failed belong to the oauth2-user flow (T11), not to this client;
//   - a Databricks token never reaches a host that is not the workspace's: asserted on the headers the stub RECEIVED.
//
//   node --test server/domains/agents/a2aClient.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { A2aError, a2aConfig, isDatabricksUrl } from './a2aGuard.ts'
import { callAgent, createIdGate, fetchAgentCard, validateAgentCard } from './a2aClient.ts'
import { startA2aStub } from '../../../tests/helpers/a2aStub.mjs'

const TOKEN = ['tok', 'en', Math.random().toString(36).slice(2), 'x'.repeat(12)].join('_') // built at runtime: the secret scan blocks token-shaped literals

const local = (extra: Record<string, string> = {}) => a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1', ...extra })
/** The credential of a workspace host: the stub plays the workspace's App (the only host a Databricks token may reach). */
const workspaceCred = (stub: { port: number }, token: string | null = TOKEN) => {
  const cfg = local({ A2A_ALLOWED_HOSTS: `databricks:127.0.0.1:${stub.port}` })
  return { cfg, credential: { token, allowUrl: (u: URL) => isDatabricksUrl(u, cfg) } }
}
const code = (c: string) => (e: unknown) => e instanceof A2aError && e.code === c
const authHeaders = (stub: { requests: { headers: Record<string, string | undefined> }[] }) => stub.requests.map((r) => r.headers.authorization)

async function withStub<T>(opts: Record<string, unknown>, fn: (stub: any) => Promise<T>): Promise<T> {
  const stub = await startA2aStub(opts)
  try {
    return await fn(stub)
  } finally {
    await stub.close()
  }
}

// ---- the card ---------------------------------------------------------------------------------------------------------------------------

test('the card is fetched with no credential and summarised', async () => {
  await withStub({}, async (stub) => {
    const raw = await fetchAgentCard(stub.cardUrl, { cfg: local() })
    assert.deepEqual(authHeaders(stub), [undefined], 'the card request carries no Authorization')
    assert.equal(stub.requests[0].headers.cookie, undefined)
    const s = validateAgentCard(raw, { allowUrl: () => true, cfg: local() })
    assert.equal(s.name, 'Agente de teste')
    assert.equal(s.streaming, true)
    assert.equal(s.interfaceUrl, stub.rpcUrl)
    assert.deepEqual(s.authKinds, ['http'])
    assert.equal(s.skills[0]?.id, 'echo')
  })
})

test('a card is validated: no interface, a 0.x interface, a private interface and a foreign host are invalid_card', async () => {
  await withStub({}, async (stub) => {
    const ok = await fetchAgentCard(stub.cardUrl, { cfg: local() })
    const allow = (u: URL) => u.host === `127.0.0.1:${stub.port}`
    const bad = (mut: (c: any) => void) => {
      const c = structuredClone(ok) as any
      mut(c)
      return () => validateAgentCard(c, { allowUrl: allow, cfg: local() })
    }
    assert.throws(bad((c) => (c.supportedInterfaces = [])), code('invalid_card'))
    assert.throws(bad((c) => (c.supportedInterfaces[0].protocolVersion = '0.3')), code('invalid_card'))
    assert.throws(bad((c) => (c.supportedInterfaces[0].protocolBinding = 'GRPC')), code('invalid_card'))
    assert.throws(bad((c) => (c.supportedInterfaces[0].url = 'https://10.0.0.5/rpc')), code('invalid_card'), 'a private address')
    assert.throws(bad((c) => (c.supportedInterfaces[0].url = 'http://localhost:1/rpc')), code('invalid_card'), 'another host: the credential is never sent there')
    assert.throws(bad((c) => (c.name = '')), code('invalid_card'))
    assert.throws(() => validateAgentCard('nope', { allowUrl: allow, cfg: local() }), code('invalid_card'))
    // only schemes this client cannot satisfy
    assert.throws(bad((c) => (c.securitySchemes = { k: { apiKeySecurityScheme: { name: 'x' } } })), code('unsupported_auth'))
  })
})

test('a summary strips control characters and caps the description at 300 characters', async () => {
  await withStub({}, async (stub) => {
    const c = await fetchAgentCard(stub.cardUrl, { cfg: local() })
    const raw = { ...(c as object), name: 'Bom\u0000\u001b[31m agente', description: `${'d'.repeat(500)}\u0007` } as any
    const s = validateAgentCard(raw, { allowUrl: () => true, cfg: local() })
    assert.equal(s.description.length, 300)
    assert.doesNotMatch(s.name + s.description, /[\u0000-\u001f]/)
  })
})

test('card failures map to guard codes: 401 auth_required, 403 no_access, a page that is not JSON invalid_card, over the cap unavailable, a redirect blocked_url', async () => {
  for (const [cardScenario, expected] of [['http401', 'auth_required'], ['http403', 'no_access'], ['html', 'invalid_card'], ['huge', 'unavailable'], ['redirect', 'blocked_url']] as const) {
    await withStub({ cardScenario }, async (stub) => {
      await assert.rejects(fetchAgentCard(stub.cardUrl, { cfg: local() }), code(expected), cardScenario)
      assert.ok(stub.requests.every((r: any) => r.path === '/.well-known/agent-card.json'), 'a redirect is not followed: the stub saw only the card request')
    })
  }
})

test('https only and no private hosts without the local switch: the card URL itself is blocked_url', async () => {
  await assert.rejects(fetchAgentCard('http://127.0.0.1:9/.well-known/agent-card.json', { cfg: a2aConfig({}) }), code('blocked_url'))
  await assert.rejects(fetchAgentCard('https://169.254.169.254/.well-known/agent-card.json', { cfg: a2aConfig({}) }), code('blocked_url'))
  await assert.rejects(fetchAgentCard('https://10.0.0.5/card', { cfg: a2aConfig({}) }), code('blocked_url'))
  await assert.rejects(fetchAgentCard('file:///etc/passwd', { cfg: a2aConfig({}) }), code('blocked_url'))
})

// ---- one call ---------------------------------------------------------------------------------------------------------------------------

test('streaming: SendStreamingMessage framing, progress steps, the text of the artifacts, the ids', async () => {
  await withStub({ reply: 'um dois três' }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    const steps: string[] = []
    const r = await callAgent({ cardUrl: stub.cardUrl, credential, text: 'oi', cfg, onProgress: (s) => steps.push(s.step) })
    assert.equal(r.state, 'completed')
    assert.equal(r.text, 'um dois três')
    assert.equal(r.contextId, 'ctx-1')
    assert.equal(r.taskId, 'task-1')
    const [req] = stub.rpcRequests('SendStreamingMessage')
    assert.equal(req.rpc.jsonrpc, '2.0')
    assert.equal(req.headers.authorization, `Bearer ${TOKEN}`, 'the workspace host gets the invoker token')
    assert.match(req.headers.accept, /text\/event-stream/)
    assert.equal(req.headers['a2a-version'], '1.0')
    assert.equal(req.rpc.params.message.role, 'ROLE_USER')
    assert.deepEqual(req.rpc.params.message.parts, [{ text: 'oi' }])
    assert.match(req.rpc.params.message.messageId, /^[0-9a-f-]{36}$/)
    assert.ok(steps.length >= 2, `progress steps: ${steps.join('|')}`)
    assert.equal(stub.rpcRequests('SendMessage').length, 0)
  })
})

test('polling: SendMessage then GetTask until the task is terminal', async () => {
  await withStub({ streaming: false, scenario: 'working', workingPolls: 2, reply: 'pronto' }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    const r = await callAgent({ cardUrl: stub.cardUrl, credential, text: 'oi', cfg, pollMs: 5 })
    assert.equal(r.state, 'completed')
    assert.equal(r.text, 'pronto')
    assert.equal(stub.rpcRequests('SendMessage').length, 1)
    assert.equal(stub.rpcRequests('GetTask').length, 3, 'two working polls, then the completed one')
    assert.equal(stub.rpcRequests('SendStreamingMessage').length, 0)
  })
})

test('a bare Message answer is the text; input_required, auth_required and failed are states, not text', async () => {
  for (const streaming of [true, false]) {
    await withStub({ streaming, scenario: 'message', reply: 'só mensagem' }, async (stub) => {
      const { cfg, credential } = workspaceCred(stub)
      assert.equal((await callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg })).text, 'só mensagem')
      for (const [scenario, state] of [['input_required', 'input_required'], ['auth_required', 'auth_required'], ['failed', 'failed']] as const) {
        stub.scenario = scenario
        const r = await callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg })
        assert.equal(r.state, state, `${streaming ? 'stream' : 'poll'} ${scenario}`)
      }
    })
  }
})

test('the contextId (and an interrupted task id) continues the conversation', async () => {
  await withStub({ scenario: 'input_required' }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    const first = await callAgent({ cardUrl: stub.cardUrl, credential, text: 'tempo?', cfg })
    assert.equal(first.state, 'input_required')
    assert.equal(first.text, 'qual cidade?')
    stub.scenario = 'complete'
    await callAgent({ cardUrl: stub.cardUrl, credential, text: 'Recife', cfg, contextId: first.contextId, taskId: first.taskId })
    assert.deepEqual(stub.contextSeen, [{ contextId: '', taskId: '' }, { contextId: 'ctx-1', taskId: 'task-1' }])
  })
})

test('CancelTask is sent when the caller aborts (Stop), while streaming and while polling', async () => {
  await withStub({ scenario: 'drip', reply: 'a b c d e f g h', dripMs: 40 }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    const ac = new AbortController()
    const r = await callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg, signal: ac.signal, onProgress: (p) => p.step === 'submitted' && ac.abort() })
    assert.equal(r.state, 'canceled')
    assert.deepEqual(stub.cancelled, ['task-1'])
    assert.equal(stub.rpcRequests('CancelTask')[0].headers.authorization, `Bearer ${TOKEN}`)
  })
  await withStub({ streaming: false, scenario: 'working', workingPolls: 50 }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 60)
    const r = await callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg, signal: ac.signal, pollMs: 10 })
    assert.equal(r.state, 'canceled')
    assert.deepEqual(stub.cancelled, ['task-1'])
  })
})

test('an abort before anything started is canceled and sends nothing', async () => {
  await withStub({}, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    const ac = new AbortController()
    ac.abort()
    assert.equal((await callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg, signal: ac.signal })).state, 'canceled')
    assert.equal(stub.requests.length, 0)
  })
})

// ---- every guard code ---------------------------------------------------------------------------------------------------------------------

test('every guard code is reached through the stub', async () => {
  // no_token: the strategy has nothing to send, and nothing is sent
  await withStub({}, async (stub) => {
    const { cfg, credential } = workspaceCred(stub, null)
    await assert.rejects(callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg }), code('no_token'))
    assert.equal(stub.rpcRequests('SendStreamingMessage').length, 0)
  })
  // auth_required / no_access / unavailable from the RPC endpoint
  for (const [scenario, expected] of [['http401', 'auth_required'], ['http403', 'no_access'], ['http500', 'unavailable'], ['badjson', 'unavailable'], ['huge', 'unavailable']] as const) {
    await withStub({ scenario, streaming: false }, async (stub) => {
      const { cfg, credential } = workspaceCred(stub)
      await assert.rejects(callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg }), code(expected), scenario)
    })
  }
  // blocked_url: the RPC endpoint redirects (to the metadata address); the redirect is not followed
  await withStub({ scenario: 'redirect', streaming: false }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    await assert.rejects(callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg }), code('blocked_url'))
  })
  // invalid_card / unsupported_auth
  await withStub({ cardScenario: 'no_interfaces' }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    await assert.rejects(callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg }), code('invalid_card'))
  })
  await withStub({ securitySchemes: { k: { apiKeySecurityScheme: { name: 'x' } } } }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    await assert.rejects(callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg }), code('unsupported_auth'))
  })
  // timeout: a stalled agent
  await withStub({ scenario: 'stall', streaming: false }, async (stub) => {
    const { credential } = workspaceCred(stub)
    const cfg = local({ A2A_ALLOWED_HOSTS: `databricks:127.0.0.1:${stub.port}`, A2A_REQUEST_TIMEOUT_MS: '150' })
    await assert.rejects(callAgent({ cardUrl: stub.cardUrl, credential: { ...credential, allowUrl: (u: URL) => isDatabricksUrl(u, cfg) }, text: 'x', cfg }), code('timeout'))
  })
})

test('a card that changed its authentication since registration is refused before the credential is sent', async () => {
  await withStub({}, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    stub.securitySchemes = { o: { oauth2SecurityScheme: { flows: {} } } }
    await assert.rejects(callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg, expectAuthKinds: ['http'] }), code('invalid_card'))
    assert.equal(stub.rpcRequests('SendStreamingMessage').length, 0)
    assert.ok(!authHeaders(stub).some(Boolean), 'no request carried the credential')
  })
})

test('a card that returns a task whose ids are too long, or a result past the byte cap, never grows the text unbounded', async () => {
  await withStub({ reply: 'z'.repeat(50_000) }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    const r = await callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg })
    assert.ok(r.text.length <= 20_000, `capped, got ${r.text.length}`)
  })
})

// ---- the token rule -----------------------------------------------------------------------------------------------------------------------

test('a Databricks token never reaches a host that is not the workspace\'s: not the card host, not the card\'s other interfaces', async () => {
  // the stub is NOT a workspace host here: the call is refused before any request carries the token
  await withStub({}, async (stub) => {
    const cfg = local()
    const credential = { token: TOKEN, allowUrl: (u: URL) => isDatabricksUrl(u, cfg) }
    await assert.rejects(callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg }), (e: unknown) => e instanceof A2aError && ['blocked_url', 'invalid_card'].includes(e.code))
    for (const r of stub.requests) assert.equal(r.headers.authorization, undefined, `${r.path} carried a credential`)
    assert.ok(!JSON.stringify(stub.requests).includes(TOKEN), 'the token is nowhere in what the stub received')
  })
  // a workspace host whose card points an interface at another host: refused, and the token goes nowhere
  await withStub({ cardScenario: 'other_host' }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    await assert.rejects(callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg }), code('invalid_card'))
    assert.ok(!JSON.stringify(stub.requests).includes(TOKEN))
  })
  // the same call to a workspace host does carry it (the rule is a boundary, not a block)
  await withStub({}, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    await callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg })
    assert.equal(stub.rpcRequests('SendStreamingMessage')[0].headers.authorization, `Bearer ${TOKEN}`)
  })
})

test('errors never carry the token, the host path or text of the remote', async () => {
  await withStub({ scenario: 'http500', streaming: false }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    const e = (await callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg }).catch((x) => x)) as A2aError
    assert.ok(e instanceof A2aError)
    assert.ok(!String(e.message).includes(TOKEN))
    assert.ok(!String(e.message).includes('boom'), 'the remote body is not echoed')
  })
})

test('task and context ids are opaque handles: a bad charset, an over-long id, the credential or a token-shaped value is dropped, a normal id is kept', async () => {
  for (const [id, kept] of [['ctx-1', true], ['a1b2c3d4-e5f6:7', true], ['x'.repeat(128), true], ['x'.repeat(129), false], ['has space', false], ['<script>', false], ['../x', false], ['', false]] as const) {
    await withStub({ taskId: id, contextId: id }, async (stub) => {
      const { cfg, credential } = workspaceCred(stub)
      const r = await callAgent({ cardUrl: stub.cardUrl, credential, text: 'x', cfg })
      assert.equal(r.contextId, kept ? id : '', `context ${JSON.stringify(id)}`)
      assert.equal(r.taskId, kept ? id : '', `task ${JSON.stringify(id)}`)
    })
  }
  await withStub({ taskId: `pre${TOKEN}`, contextId: TOKEN }, async (stub) => {
    const { cfg, credential } = workspaceCred(stub)
    const r = await callAgent({ cardUrl: stub.cardUrl, credential: { ...credential, secrets: [TOKEN] }, text: 'x', cfg })
    assert.equal(r.contextId, '')
    assert.equal(r.taskId, '')
  })
})

test('the id gate is the one way an id is held: unsafe ones empty both ids for the rest of the call, token-shaped ones included (no exact secret needed)', () => {
  const g = createIdGate([])
  g.take('context', 'ctx-1')
  g.take('task', 'task-1')
  assert.deepEqual([g.context, g.task, g.dropped], ['ctx-1', 'task-1', false])
  g.take('context', 5)
  g.take('task', '')
  assert.deepEqual([g.context, g.task, g.dropped], ['ctx-1', 'task-1', false], 'non-strings and empty values are ignored, not dropped')
  const shapes = [['eyJabcdefgh', 'ijklmnop', 'qrstuvwx'].join('.'), `dapi${'0123456789abcdef'.repeat(2)}`, `ya29.${'a'.repeat(30)}`, `1//${'b'.repeat(30)}`]
  for (const bad of shapes) {
    const h = createIdGate([])
    h.take('context', 'ctx-1')
    h.take('task', bad)
    assert.deepEqual([h.context, h.task, h.dropped], ['', '', true], bad.slice(0, 6))
    h.take('context', 'ctx-2')
    assert.equal(h.context, '', 'once dropped, a later good id is not trusted')
  }
  const x = createIdGate([TOKEN])
  x.take('task', `a${TOKEN}b`)
  assert.equal(x.dropped, true)
})
