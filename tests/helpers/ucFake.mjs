// A fake Databricks workspace for the Unity Gateway agent source (agents-t9). Nothing here is real data; the shapes mirror docs/spikes/unity-agents.md:
//   GET  /api/2.0/serving-endpoints           lists ONLY the endpoints the bearer's user may see (CAN_VIEW or better)
//   GET  /api/2.0/serving-endpoints/<name>    403 PERMISSION_DENIED without permission, 404 ENDPOINT_NOT_FOUND for an unknown name
//   POST /serving-endpoints/responses         403 PERMISSION_DENIED without CAN_QUERY; else a Responses-API SSE stream (or JSON when stream is false)
//   GET  /api/2.1/unity-catalog/agent-services  200 with the configured services (T0: empty); no invocation route exists
// The "bearer -> user" table is the test's: an unknown token is a 401, so a test that sends the app's token or none fails visibly.
// Every request is recorded (method, path, the bearer and the parsed body) so a test can assert which identity reached which route.
import http from 'node:http'

/**
 * @typedef {{ name: string, task?: string|null, description?: string, ready?: boolean, can?: string[], canQuery?: string[],
 *   reply?: string[], events?: object[], hang?: boolean, redirectTo?: string, status?: number, noBody?: boolean }} FakeEndpoint
 * `can` = emails that may see/read the endpoint; `canQuery` = emails that may invoke it (default: same as `can`).
 * @param {{ tokens: Record<string, string>, endpoints?: FakeEndpoint[], agentServices?: object[], listHang?: boolean, listStatus?: number }} cfg
 */
export async function startUcFake(cfg) {
  const endpoints = cfg.endpoints ?? []
  const requests = []
  const userOf = (req) => {
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''))
    return m ? cfg.tokens[m[1]] ?? null : null
  }
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const denied = (res) => json(res, 403, { error_code: 'PERMISSION_DENIED', message: 'User does not have permission' })
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url, 'http://x')
      let body = null
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
      } catch {
        body = null
      }
      const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''))?.[1] ?? null
      requests.push({ method: req.method, path: url.pathname, bearer, body, hasAuth: !!req.headers.authorization })
      const who = userOf(req)
      if (!who) return json(res, 401, { error_code: 'UNAUTHENTICATED', message: 'invalid token' })
      const sees = (e) => (e.can ?? []).includes(who)
      const queries = (e) => (e.canQuery ?? e.can ?? []).includes(who)

      if (req.method === 'GET' && url.pathname === '/api/2.0/serving-endpoints') {
        if (cfg.listHang) return // never answers: the source's own budget must cut it
        if (cfg.listStatus) return json(res, cfg.listStatus, { error_code: 'INTERNAL_ERROR', message: 'boom' })
        return json(res, 200, {
          endpoints: endpoints.filter(sees).map((e) => ({
            name: e.name,
            task: e.task === undefined ? null : e.task,
            description: e.description,
            state: { ready: e.ready === false ? 'NOT_READY' : 'READY', config_update: 'NOT_UPDATING' },
            creator: 'someone@example.invalid',
            last_updated_timestamp: 1_700_000_000_000,
          })),
        })
      }
      const one = /^\/api\/2\.0\/serving-endpoints\/([^/]+)$/.exec(url.pathname)
      if (req.method === 'GET' && one) {
        const e = endpoints.find((x) => x.name === decodeURIComponent(one[1]))
        if (!e) return json(res, 404, { error_code: 'ENDPOINT_NOT_FOUND', message: 'nope' })
        if (!sees(e)) return denied(res)
        return json(res, 200, {
          name: e.name,
          task: e.task === undefined ? null : e.task,
          description: e.description,
          state: { ready: e.ready === false ? 'NOT_READY' : 'READY' },
          last_updated_timestamp: 1_700_000_000_000,
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/2.1/unity-catalog/agent-services') return json(res, 200, { agent_services: cfg.agentServices ?? [] })
      if (req.method === 'POST' && url.pathname === '/serving-endpoints/responses') {
        const e = endpoints.find((x) => x.name === body?.model)
        if (!e) return json(res, 404, { error_code: 'ENDPOINT_NOT_FOUND', message: 'nope' })
        if (!queries(e)) return denied(res)
        if (e.hang) return
        if (e.redirectTo) {
          res.writeHead(302, { location: e.redirectTo })
          return res.end()
        }
        if (e.status && e.status !== 200) return json(res, e.status, { error_code: 'INTERNAL_ERROR', message: 'upstream failed with a secret-looking detail' })
        const deltas = e.reply ?? ['ok']
        if (body?.stream === false) return json(res, 200, { id: 'resp_1', output: [{ type: 'message', content: [{ type: 'output_text', text: deltas.join('') }] }] })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
        send('response.created', { response: { id: 'resp_1' } })
        for (const ev of e.events ?? []) send(ev.type, ev)
        if (!e.noBody) for (const d of deltas) send('response.output_text.delta', { delta: d })
        send('response.completed', { response: { id: 'resp_1', output: [{ type: 'message', content: [{ type: 'output_text', text: deltas.join('') }] }] } })
        return res.end()
      }
      return json(res, 404, { error_code: 'ENDPOINT_NOT_FOUND', message: 'no such route' })
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ port: 0, host: '127.0.0.1' }, resolve)
  })
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    endpoints,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(resolve)
      }),
  }
}
