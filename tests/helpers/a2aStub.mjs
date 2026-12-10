// A loopback A2A 1.0 agent for the offline tests (design-agents §7, T10). It speaks the JSON-RPC binding of the protocol over plain http on
// 127.0.0.1, so a test runs the real client through the real a2aGuard under `A2A_ALLOW_INSECURE_LOCAL=1` and never reaches the network.
//
//   const stub = await startA2aStub({ scenario: 'complete' })
//   stub.cardUrl            http://127.0.0.1:<port>/.well-known/agent-card.json
//   stub.requests           every request it received: { method, path, headers, rpc, body }, in order (a test asserts on the headers the stub SAW)
//   stub.scenario = '…'     changes the behaviour for the next request
//   await stub.close()
//
// Scenarios (what the RPC endpoint does):
//   complete        SendMessage / SendStreamingMessage answer a completed task with the artifact text `reply`
//   working         SendMessage answers a working task; GetTask answers working `workingPolls` times, then completed
//   message         the answer is a bare Message (no task)
//   input_required  the task stops at input-required (the next message continues it)
//   auth_required   the task stops at auth-required
//   failed          the task ends failed
//   drip            streaming: one SSE event per `dripMs` (status, then several artifact chunks, then completed)
//   stall           the response never arrives (a test aborts it)
//   huge            a body past any byte cap
//   http401 | http403 | http500    the RPC endpoint refuses (the card stays public)
//   redirect        the RPC endpoint answers 302 to `redirectTo`
//   badjson         a 200 that is not JSON
// The card never needs a credential; `cardScenario` changes it: 'ok' | 'no_interfaces' | 'other_host' (an interface on another host) |
// 'v03' (a 0.x interface) | 'private_interface' (an interface on 10.0.0.5) | 'huge' | 'http401' | 'http403' | 'redirect' | 'html'.
import http from 'node:http'

const STATE = (s) => `TASK_STATE_${s.toUpperCase().replace(/-/g, '_')}`

export async function startA2aStub(opts = {}) {
  /** @type {any} */
  const stub = {
    scenario: opts.scenario ?? 'complete',
    cardScenario: opts.cardScenario ?? 'ok',
    streaming: opts.streaming ?? true,
    contextId: opts.contextId ?? 'ctx-1',
    taskId: opts.taskId ?? 'task-1',
    // ids given explicitly are what this remote ALWAYS answers with (a hostile one that echoes a credential, whatever it was sent); by default it echoes the ids it was sent
    fixedIds: opts.contextId !== undefined || opts.taskId !== undefined,
    reply: opts.reply ?? 'olá do agente',
    dripMs: opts.dripMs ?? 5,
    workingPolls: opts.workingPolls ?? 2,
    redirectTo: opts.redirectTo ?? 'http://169.254.169.254/latest/meta-data/',
    securitySchemes: opts.securitySchemes ?? { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    requests: [],
    cancelled: [],
    contextSeen: [],
    pollsSeen: 0,
  }
  let n = 0
  const nextId = (p) => `${p}-${++n}`

  const card = () => {
    const base = `http://127.0.0.1:${stub.port}`
    const itf = (url, version = '1.0') => ({ url, protocolBinding: 'JSONRPC', protocolVersion: version })
    const c = {
      name: opts.name ?? 'Agente de teste',
      description: opts.description ?? 'Responde perguntas de teste.',
      version: '1.0.0',
      supportedInterfaces: [itf(`${base}/rpc`)],
      capabilities: { streaming: stub.streaming },
      securitySchemes: stub.securitySchemes,
      skills: [{ id: 'echo', name: 'Eco', description: 'Repete a pergunta.', tags: ['teste'] }],
    }
    if (stub.cardScenario === 'no_interfaces') c.supportedInterfaces = []
    if (stub.cardScenario === 'other_host') c.supportedInterfaces = [itf('http://localhost:1/rpc')]
    if (stub.cardScenario === 'v03') c.supportedInterfaces = [itf(`${base}/rpc`, '0.3')]
    if (stub.cardScenario === 'private_interface') c.supportedInterfaces = [itf('https://10.0.0.5/rpc')]
    return c
  }

  const task = (state, extra = {}) => ({
    id: extra.id ?? stub.taskId,
    contextId: extra.contextId ?? stub.contextId,
    status: { state: STATE(state), ...(extra.message ? { message: { messageId: nextId('m'), role: 'ROLE_AGENT', parts: [{ text: extra.message }] } } : {}) },
    ...(extra.artifacts ? { artifacts: extra.artifacts } : {}),
  })
  const artifact = (text, id = 'a1') => ({ artifactId: id, parts: [{ text }] })

  function result(method, params) {
    const msg = params?.message
    if (method === 'GetTask') {
      stub.pollsSeen++
      if (stub.scenario === 'working' && stub.pollsSeen <= stub.workingPolls) return { id: params.id, contextId: stub.contextId, status: { state: STATE('working') } }
      return task('completed', { id: params.id, artifacts: [artifact(stub.reply)] })
    }
    if (method === 'CancelTask') {
      stub.cancelled.push(params?.id)
      return task('canceled', { id: params?.id })
    }
    stub.contextSeen.push({ contextId: msg?.contextId ?? '', taskId: msg?.taskId ?? '' })
    const contextId = stub.fixedIds ? stub.contextId : msg?.contextId || stub.contextId
    const id = stub.fixedIds ? stub.taskId : msg?.taskId || stub.taskId
    switch (stub.scenario) {
      case 'message':
        return { message: { messageId: nextId('m'), role: 'ROLE_AGENT', contextId, parts: [{ text: stub.reply }] } }
      case 'working':
        return { task: task('working', { id, contextId }) }
      case 'input_required':
        return { task: task('input-required', { id, contextId, message: 'qual cidade?' }) }
      case 'auth_required':
        return { task: task('auth-required', { id, contextId }) }
      case 'failed':
        return { task: task('failed', { id, contextId, message: 'quebrou' }) }
      default:
        return { task: task('completed', { id, contextId, artifacts: [artifact(stub.reply)] }) }
    }
  }

  function streamEvents(params) {
    const msg = params?.message
    const contextId = stub.fixedIds ? stub.contextId : msg?.contextId || stub.contextId
    const id = stub.fixedIds ? stub.taskId : msg?.taskId || stub.taskId
    const status = (state, text) => ({ statusUpdate: { taskId: id, contextId, status: { state: STATE(state), ...(text ? { message: { messageId: nextId('m'), role: 'ROLE_AGENT', parts: [{ text }] } } : {}) } } })
    stub.contextSeen.push({ contextId: msg?.contextId ?? '', taskId: msg?.taskId ?? '' })
    if (stub.scenario === 'message') return [{ message: { messageId: nextId('m'), role: 'ROLE_AGENT', contextId, parts: [{ text: stub.reply }] } }]
    if (stub.scenario === 'input_required') return [{ task: task('submitted', { id, contextId }) }, status('input-required', 'qual cidade?')]
    if (stub.scenario === 'auth_required') return [{ task: task('submitted', { id, contextId }) }, status('auth-required')]
    if (stub.scenario === 'failed') return [{ task: task('submitted', { id, contextId }) }, status('failed', 'quebrou')]
    const words = stub.reply.split(' ')
    const chunks = words.map((w, i) => ({ artifactUpdate: { taskId: id, contextId, append: i > 0, lastChunk: i === words.length - 1, artifact: artifact(i ? ` ${w}` : w) } }))
    return [{ task: task('submitted', { id, contextId }) }, status('working', 'pensando'), ...chunks, status('completed')]
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      let rpc = null
      try {
        rpc = body ? JSON.parse(body) : null
      } catch {
        /* not JSON: recorded as null */
      }
      stub.requests.push({ method: req.method, path: req.url, headers: { ...req.headers }, rpc, body })
      const json = (status, value, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers })
        res.end(JSON.stringify(value))
      }

      if (req.url === '/.well-known/agent-card.json') {
        switch (stub.cardScenario) {
          case 'http401': return json(401, { error: 'no' })
          case 'http403': return json(403, { error: 'no' })
          case 'redirect': res.writeHead(302, { location: stub.redirectTo }); return res.end()
          case 'html': res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>login</html>')
          case 'huge': res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ...card(), pad: 'x'.repeat(400 * 1024) }))
          default: return json(200, card())
        }
      }
      if (req.url !== '/rpc' || req.method !== 'POST') return json(404, { error: 'not found' })

      switch (stub.scenario) {
        case 'http401': return json(401, { error: 'unauthorized' })
        case 'http403': return json(403, { error: 'forbidden' })
        case 'http500': return json(500, { error: 'boom' })
        case 'redirect': res.writeHead(302, { location: stub.redirectTo }); return res.end()
        case 'badjson': res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{not json')
        case 'huge': res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc?.id, result: { message: { messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: 'y'.repeat(6 * 1024 * 1024) }] } } }))
        case 'stall': return // the response never comes
        default:
      }
      const ok = (value) => json(200, { jsonrpc: '2.0', id: rpc?.id, result: value })
      if (rpc?.method === 'SendStreamingMessage') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const events = streamEvents(rpc.params)
        let i = 0
        const tick = () => {
          if (res.destroyed || i >= events.length) return res.end()
          res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: events[i++] })}\n\n`)
          setTimeout(tick, stub.dripMs)
        }
        tick()
        return
      }
      if (['SendMessage', 'GetTask', 'CancelTask'].includes(rpc?.method)) return ok(result(rpc.method, rpc.params))
      return json(200, { jsonrpc: '2.0', id: rpc?.id ?? null, error: { code: -32601, message: 'method not found' } })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  stub.port = server.address().port
  stub.origin = `http://127.0.0.1:${stub.port}`
  stub.cardUrl = `${stub.origin}/.well-known/agent-card.json`
  stub.rpcUrl = `${stub.origin}/rpc`
  stub.rpcRequests = (method) => stub.requests.filter((r) => r.rpc?.method === method)
  stub.close = () => new Promise((resolve) => (server.closeAllConnections?.(), server.close(() => resolve())))
  return stub
}
