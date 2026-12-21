#!/usr/bin/env node
// Fake Databricks AI Gateway for tests, CI smoke and local runs without a
// workspace. It speaks the OpenAI-compatible shapes server/llm.js reads
// (contract-tested in tests/fakeGateway.test.mjs):
//
//   POST /serving-endpoints/chat/completions
//     stream:true  → SSE `data: {chunk}` lines: delta.role, `reasoning_content`
//                    (DeepSeek-style), delta.content pieces, or indexed
//                    delta.tool_calls with fragmented `function.arguments` and
//                    finish_reason "tool_calls"; `usage` (with the prompt-cache
//                    counters) on the first and on the finish_reason chunk;
//                    `data: [DONE]`. Shapes pinned to a real gateway recording:
//                    tests/fixtures/gateway-shapes.live.json.
//     stream:false → { choices[0].message.content, usage } (titles, intent
//                    classifier, studio tweaks).
//   POST /serving-endpoints/embeddings → { data[].embedding (1024 floats), usage }
//   POST /ai-gateway/typesafe/v1/systemone → System One (OpenJev): { model, answers: { <question>: { noul } }, usage }
//                    deck/document/spreadsheet answer 0.97 when the message matches the same
//                    keywords as the Haiku intent router above, every other question 0.02;
//                    "[fake:openjev:error]" in the message → HTTP 422
//   GET  /api/2.0/serving-endpoints     → chat endpoints (model discovery)
//   GET  /api/2.0/preview/scim/v2/Me    → a user without groups
//   anything else                       → 404 { error_code: "ENDPOINT_NOT_FOUND" }
//
// Behaviour is chosen from the LAST user message, so a test or the smoke can
// ask for a scenario through the prompt it already sends:
//   - asks for a document ("documento"/"document"/"relatório"/"report")
//       → one sentence + a valid ```prism-block``` of type "document"
//       (title taken from `título "X"` / `title "X"` when present)
//   - "[fake:tool]" with `tools` in the request and no tool result yet
//       → a tool call to the first tool, arguments {"question":"fake"}
//   - "[fake:tool:<name>]" with a tool of that name in the request and no tool
//       result yet → a call to THAT tool (several markers chain: the Nth tool round
//       makes the Nth call, each with the "[fake:args:...]" that follows it); its arguments are "[fake:args:<base64url
//       JSON>]" when the prompt carries one, else a canned set per artifact tool
//       (create_deck / create_spreadsheet / create_document), else {}. A tool the
//       request does not offer → the text "fake: tool <name> not offered"
//   - "[fake:fence:<base64url JSON>]" → the answer carries that JSON as a ```prism-block``` fence: right away, or (with a tool call in the same prompt)
//       after the tool result, which is what a model does when a tool refused and it writes the artifact inline anyway
//   - "[fake:error]" → HTTP 503 with a gateway-style error body
//   - the memory extractor (server/domains/memory/memory.ts, non-streaming) answers the JSON
//       of "[fake:memory:<base64url JSON>]" when the message carries one, else
//       {"memories":[]}
//   - "[fake:deck]" → a ```prism-block``` of type "deck-outline" (3 slides);
//       the per-slide materialization calls then get one <section> each, and
//       the intent router reports deck:true for presentation-like prompts
//       (and spreadsheet:true for "planilha"/"spreadsheet"/"excel"/"xlsx")
//   - "[fake:made-up-asset]" in a slide's brief → that slide names an asset by its label ("Illustration Network") and one by an id nothing matches;
//   - "[fake:slide-overflow]" in a slide's brief → that slide is first written with a box its text overflows (data-fake="overflow");
//       the visual review's fix call ("Você corrige problemas VISUAIS…") then returns the same text without the overflow (data-fake="fixed"), and a fix of any
//       other slide returns it as it was. "[fake:vision-issue]" in a slide's brief arms ONE high `contrast` issue for the next vision call ("Você revisa o
//       ASPECTO VISUAL…"; unarmed it answers {"issues":[]}); the fix of such a slide (data-fake="vision") comes back marked data-fake="vision-fixed"
//   - otherwise → "OK" (after a tool result: "The tool returned: <result>")
//
// Tests can also HOLD a request: gw.hold(match) parks every request for which
// match({ method, path, body }) is true (a streaming chat request after its
// first chunks, so it is in flight mid-stream; anything else before answering)
// until release() (`hold(match, { head: 4 })` parks a stream after 4 chunks instead of 2). A caller that gives up meanwhile is recorded in gw.aborted
// ({ method, path, body, at }), which is how the abort tests observe that the
// app cancelled its gateway call.
//
//   node scripts/fake-gateway.mjs [--port 8787]     # prints the base URL
//   DATABRICKS_HOST=http://127.0.0.1:8787 node server/appkit.ts
//
// Never use it as DATABRICKS_HOST for a deployed app: it answers every caller.
import http from 'node:http'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'

export const EMBEDDING_DIM = 1024 // chat_messages.embedding is vector(1024)

export const FAKE_ENDPOINTS = [
  'databricks-claude-sonnet-5-5',
  'databricks-claude-haiku-5-5',
  'databricks-claude-haiku-4-5',
  'databricks-gpt-6-luna',
  'databricks-gemini-3-8-flash',
]

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('')
  return ''
}

function lastUserText(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === 'user') return textOf(messages[i].content)
  return ''
}

const DOC_RE = /\b(documento|document|relat[óo]rio|report)\b/i
const DECK_RE = /\b(apresenta[çc][ãa]o|deck|slides?)\b/i
const SHEET_RE = /\b(planilha|spreadsheet|excel|xlsx)\b/i
// the intent classifier answers image:true only for an explicit marker, so no existing prompt turns the image tool on
const IMAGE_RE = /\[fake:image\]/
// the user turn of a per-slide materialization call (server/deckHtmlGenerate.js)
const SLIDE_RE = /<section> do slide (\d+):\s*$/
// the visual review's fakes: an overflowing slide and its fix (same words, no overflow), and the armed vision issue
let armedVisionIssues = 0
const OVERFLOW_TEXT = 'Este parágrafo é longo de propósito para não caber numa caixa estreita de uma linha só e por isso transborda o espaço reservado a ele no slide'
function overflowSlide(n, fixed) {
  const box = fixed ? 'width:900px' : 'width:320px;height:24px;overflow:hidden;white-space:nowrap'
  return `<section class="slide" data-fake="${fixed ? 'fixed' : 'overflow'}" style="display:flex;flex-direction:column;gap:12px;padding:56px 72px"><h2>Fake slide ${n}</h2><p style="${box}">${OVERFLOW_TEXT}</p></section>`
}
function reviewFix(prompt) {
  const html = /```html\n([\s\S]*?)\n```\n\nDevolva a <section> corrigida:/.exec(prompt)?.[1] ?? ''
  if (/data-fake="overflow"/.test(html)) return overflowSlide(/Fake slide (\d+)/.exec(html)?.[1] ?? '1', true)
  if (/data-fake="vision"/.test(html)) return html.replace('data-fake="vision"', 'data-fake="vision-fixed"')
  return html
}
const roughTokens = (s) => Math.max(1, Math.ceil(String(s).length / 4))

/** Deterministic unit vector for an input string (same text → same vector). */
export function fakeEmbedding(text) {
  const out = new Array(EMBEDDING_DIM)
  let seed = createHash('sha256').update(String(text)).digest()
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    if (i % 32 === 0 && i) seed = createHash('sha256').update(seed).digest()
    out[i] = seed[i % 32] / 127.5 - 1
  }
  const norm = Math.sqrt(out.reduce((a, x) => a + x * x, 0)) || 1
  return out.map((x) => x / norm)
}

function deckOutlineAnswer() {
  const outline = {
    type: 'deck-outline',
    title: 'Fake deck',
    slides: [
      { kind: 'cover', headline: 'Fake deck' },
      { kind: 'content', headline: 'Second slide', content: 'One point.' },
      { kind: 'closing', headline: 'Thanks' },
    ],
  }
  return `Here is the plan.\n\n\`\`\`prism-block\n${JSON.stringify(outline)}\n\`\`\`\n`
}

function documentAnswer(prompt) {
  const title = (/(?:t[íi]tulo|title)\s*["“']([^"”']+)["”']/i.exec(prompt) || [])[1] || 'Fake document'
  const block = { type: 'document', title, markdown: `# ${title}\n\nThis is a one-sentence paragraph written by the fake gateway.` }
  return `Here is the document.\n\n\`\`\`prism-block\n${JSON.stringify(block)}\n\`\`\`\n`
}

// Canned arguments for the artifact tools (server/domains/artifacts/artifactTools.js), so a test can
// drive a tool-created artifact with a short prompt.
export const FAKE_TOOL_ARGS = {
  create_deck: {
    title: 'Fake tool deck',
    slides: [
      { kind: 'cover', headline: 'Fake tool deck' },
      { kind: 'content', headline: 'Second slide', content: 'One point.' },
      { kind: 'closing', headline: 'Thanks' },
    ],
  },
  create_spreadsheet: {
    title: 'Fake tool sheet',
    sheets: [{ name: 'Data', blocks: [{ kind: 'table', columns: [{ header: 'Item' }, { header: 'Qty', format: 'integer' }], rows: [['a', 1], ['b', 2]] }] }],
  },
  create_document: { title: 'Fake tool document', markdown: '# Fake tool document\n\nOne sentence from the fake gateway.' },
}

// Every "[fake:tool:<name>]" of the prompt, in order, each with the first "[fake:args:...]" between it and the next one (the canned arguments when none).
// The Nth tool round of a turn makes the Nth call, so a prompt can chain several (an update that is refused, then a create); with one marker it is the
// single call it always was.
function namedToolCalls(prompt) {
  const marks = [...prompt.matchAll(/\[fake:tool:([A-Za-z0-9_-]+)\]/g)]
  return marks.map((m, i) => {
    const from = m.index + m[0].length
    const to = i + 1 < marks.length ? marks[i + 1].index : prompt.length
    const enc = /\[fake:args:([A-Za-z0-9_-]+={0,2})\]/.exec(prompt.slice(from, to))
    return { name: m[1], args: enc ? Buffer.from(enc[1], 'base64url').toString('utf8') : null }
  })
}

function namedToolCall(prompt, body, nth = 0) {
  const call = namedToolCalls(prompt)[nth]
  if (!call) return null
  const offered = Array.isArray(body?.tools) && body.tools.some((t) => t?.function?.name === call.name)
  if (!offered) return { text: `fake: tool ${call.name} not offered` }
  return { toolCall: { name: call.name, arguments: call.args ?? JSON.stringify(FAKE_TOOL_ARGS[call.name] || {}) } }
}

const FENCE_RE = /\[fake:fence:([A-Za-z0-9_-]+={0,2})\]/
// "[fake:say:<base64url text>]": after the tool round, the model's answer is exactly that text (a scripted assistant sentence next to a card)
const SAY_RE = /\[fake:say:([A-Za-z0-9_-]+={0,2})\]/

function fenceAnswer(enc) {
  const json = Buffer.from(enc, 'base64url').toString('utf8')
  return `Here it is.\n\n\`\`\`prism-block\n${json}\n\`\`\`\n`
}

/** What the "model" does for a chat request: { text } or { toolCall }. */
export function planReply(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const prompt = lastUserText(messages)
  const lastUserIdx = messages.map((m) => m?.role).lastIndexOf('user')
  const toolResults = messages.slice(lastUserIdx + 1).filter((m) => m?.role === 'tool')
  const toolResult = toolResults.at(-1)
  if (/\[fake:error\]/.test(prompt)) return { error: true }
  const fence = FENCE_RE.exec(prompt)
  // a named call still waiting for its round (the Nth tool result asks for the (N+1)th call)
  if (toolResult && toolResults.length < namedToolCalls(prompt).length) return namedToolCall(prompt, body, toolResults.length)
  const say = SAY_RE.exec(prompt)
  if (toolResult && say) return { text: Buffer.from(say[1], 'base64url').toString('utf8') }
  if (toolResult) return { text: fence ? fenceAnswer(fence[1]) : `The tool returned: ${textOf(toolResult.content)}` }
  const named = namedToolCall(prompt, body)
  if (named) return named
  if (fence) return { text: fenceAnswer(fence[1]) }
  const tool = Array.isArray(body?.tools) ? body.tools[0]?.function?.name : null
  if (/\[fake:tool\]/.test(prompt) && tool) return { toolCall: { name: tool, arguments: '{"question":"fake"}' } }
  const system = messages.filter((m) => m?.role === 'system').map((m) => textOf(m.content)).join('\n')
  // the visual review's calls (slides T7): the fix of a slide and the vision look at its PNG
  if (/Você corrige problemas VISUAIS/.test(system)) return { text: reviewFix(prompt) }
  if (/Você revisa o ASPECTO VISUAL/.test(system)) {
    if (armedVisionIssues > 0) {
      armedVisionIssues--
      return { text: JSON.stringify({ issues: [{ rule: 'contrast', severity: 'high', where: 'logo', description: 'logo claro sobre fundo claro' }] }) }
    }
    return { text: '{"issues":[]}' }
  }
  const slide = SLIDE_RE.exec(prompt)
  if (slide) {
    const own = prompt.split('\n---\n').pop() || ''
    if (/\[fake:vision-issue\]/.test(own)) {
      armedVisionIssues++
      return { text: `<section class="slide" data-fake="vision"><h2>Fake slide ${slide[1]}</h2><p>Logo claro sobre fundo claro</p></section>` }
    }
    if (/\[fake:slide-overflow\]/.test(own)) return { text: overflowSlide(slide[1], false) }
    // a slide that names an asset by its LABEL (not its opaque id) and one with an id that matches nothing
    if (/\[fake:made-up-asset\]/.test(own)) return { text: `<section class="slide"><h2>Fake slide ${slide[1]}</h2><img data-ds-asset-id="Illustration Network" alt=""><img data-ds-asset-id="rocket-launch" alt=""></section>` }
    return { text: `<section class="slide"><h2>Fake slide ${slide[1]}</h2></section>` }
  }
  if (/\[fake:deck\]/.test(prompt)) return { text: deckOutlineAnswer() }
  if (DOC_RE.test(prompt)) return { text: documentAnswer(prompt) }
  return { text: 'OK' }
}

function nonStreamingText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const system = messages.filter((m) => m?.role === 'system').map((m) => textOf(m.content)).join('\n')
  const prompt = lastUserText(messages)
  if (/intent router/i.test(system)) {
    const doc = DOC_RE.test(prompt)
    const deck = DECK_RE.test(prompt)
    const sheet = SHEET_RE.test(prompt)
    const image = IMAGE_RE.test(prompt)
    // the client sends stop:["}"], which the real gateway strips from the output
    return `{"deck":${deck},"spreadsheet":${sheet},"image":${image},"document":${doc},"data":false`
  }
  if (/title chat conversations/i.test(system)) return '🧪 Fake conversation'
  // import-time slide kinds of a design system's cards (llm.labelDsCardKinds): a keyword read of each card's title, description and text
  if (/classifica slides-modelo/i.test(system)) {
    const KIND_WORDS = [
      ['closing', /obrigad|thank|gracias|encerramento|closing|cierre/],
      ['cover', /\bcapa\b|cover|portada/],
      ['divider', /divisor|divider|seç|secc|section/],
      ['kpi', /\bkpi|indicador|metric/],
      ['timeline', /timeline|roadmap|linha do tempo|cronograma/],
      ['comparison', /compar|matriz|matrix|versus/],
      ['architecture', /arquitetura|architecture|fluxo|diagrama/],
      ['chart', /gr[aá]fico|chart|tabela|table/],
      ['cards', /cart[aãõ]|cards|tarjeta/],
    ]
    let list = []
    try { list = JSON.parse(prompt.slice(prompt.indexOf('['))) } catch {}
    const kinds = {}
    for (const c of list) {
      const text = `${c.title} ${c.description} ${c.text}`.toLowerCase()
      kinds[c.id] = (KIND_WORDS.find(([, re]) => re.test(text)) || ['content'])[0]
    }
    return JSON.stringify({ kinds })
  }
  if (/memory extractor/i.test(system)) {
    // "[fake:memory:<base64url JSON>]" in the user's message → that JSON verbatim;
    // otherwise nothing worth remembering
    const m = /\[fake:memory:([A-Za-z0-9_-]+)\]/.exec(prompt)
    return m ? Buffer.from(m[1], 'base64url').toString('utf8') : '{"memories":[]}'
  }
  const plan = planReply(body)
  if (plan.text && plan.text !== 'OK') return plan.text
  return 'Fake conversation'
}

function usageFor(body, completionText) {
  const prompt = roughTokens(JSON.stringify(body?.messages || []))
  const completion = roughTokens(completionText || '')
  // same keys as the real gateway (Claude endpoints add the prompt-cache counters)
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
}

function chunk(base, delta, finishReason = null, usage) {
  const c = { ...base, choices: [{ index: 0, delta, finish_reason: finishReason }] }
  if (usage) c.usage = usage
  return c
}

/** The SSE chunk list for a streaming request (exposed for assertions). */
export function streamChunks(body, plan = planReply(body)) {
  const base = { id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body?.model || 'fake' }
  // Like the real gateway (recorded in tests/fixtures/gateway-shapes.live.json):
  // the first chunk carries a partial usage (completion/total still null) and
  // the final usage rides on the finish_reason chunk, not on a choices:[] chunk.
  const final = (completion) => usageFor(body, completion)
  const partial = { ...final(''), completion_tokens: null, total_tokens: null }
  const out = [chunk(base, { role: 'assistant', content: '' }, null, partial)]
  out.push(chunk(base, { reasoning_content: 'Reading the request. ' }))
  out.push(chunk(base, { reasoning_content: 'Answering briefly.' }))
  let completion
  if (plan.toolCall) {
    const a = plan.toolCall.arguments
    const cut = Math.ceil(a.length / 2)
    out.push(chunk(base, { tool_calls: [{ index: 0, id: 'call_fake_1', type: 'function', function: { name: plan.toolCall.name, arguments: '' } }] }))
    out.push(chunk(base, { tool_calls: [{ index: 0, function: { arguments: a.slice(0, cut) } }] }))
    out.push(chunk(base, { tool_calls: [{ index: 0, function: { arguments: a.slice(cut) } }] }))
    completion = plan.toolCall.name + a
    out.push(chunk(base, {}, 'tool_calls', final(completion)))
  } else {
    const text = plan.text || ''
    for (let i = 0; i < text.length; i += 24) out.push(chunk(base, { content: text.slice(i, i + 24) }))
    completion = text
    out.push(chunk(base, {}, 'stop', final(completion)))
  }
  return out
}

function sendJson(res, status, obj) {
  const data = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) })
  res.end(data)
}

async function readBody(req) {
  let raw = ''
  for await (const c of req) raw += c
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return { _raw: raw }
  }
}

/**
 * Starts the fake on 127.0.0.1. Returns { url, port, requests, lastStreamChunks, close }.
 * `requests` records { method, path, body, authorization } for every call (newest last).
 */
export async function startFakeGateway({ port = 0, host = '127.0.0.1', log = false } = {}) {
  const state = { requests: [], lastStreamChunks: [], holds: [], aborted: [], failures: [], mcpServices: false }

  // Parks the request while a matching hold is closed. Resolves true when the
  // hold opens, false when the caller went away first (recorded in `aborted`).
  function parkIfHeld(rec, res) {
    const h = state.holds.find((x) => !x.opened && x.match(rec))
    if (!h) return Promise.resolve(true)
    h.enter(rec)
    return new Promise((resolve) => {
      const onClose = () => {
        if (res.writableFinished) return
        const at = Date.now()
        state.aborted.push({ ...rec, at })
        h.abort({ ...rec, at })
        resolve(false)
      }
      res.once('close', onClose)
      h.waiters.push(() => {
        res.off('close', onClose)
        resolve(true)
      })
    })
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake')
    const body = req.method === 'POST' ? await readBody(req) : null
    // `authorization` is what the caller sent (never printed): the token-spy tests assert WHOSE token reached the gateway
    const rec = { method: req.method, path: url.pathname, body, authorization: req.headers.authorization || null }
    state.requests.push(rec)
    if (log) process.stdout.write(`${req.method} ${url.pathname}\n`)

    const streaming = req.method === 'POST' && url.pathname === '/serving-endpoints/chat/completions' && body?.stream
    // a held streaming request is parked mid-stream, below; anything else here
    if (!streaming && !(await parkIfHeld(rec, res))) return

    if (req.method === 'POST' && url.pathname === '/serving-endpoints/chat/completions') {
      const plan = state.failures.some((match) => match(rec)) ? { error: true } : planReply(body)
      if (plan.error) return sendJson(res, 503, { error_code: 'TEMPORARILY_UNAVAILABLE', message: 'fake gateway: upstream model temporarily unavailable' })
      if (body?.stream) {
        const chunks = streamChunks(body, plan)
        state.lastStreamChunks = chunks
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        // the role and first reasoning chunk go out before a hold parks the stream (hold(match, { head }) sends more: e.g. 4 = the first text too)
        const head = state.holds.find((x) => !x.opened && x.match(rec))?.head ?? 2
        for (const c of chunks.slice(0, head)) res.write(`data: ${JSON.stringify(c)}\n\n`)
        if (!(await parkIfHeld(rec, res))) return
        for (const c of chunks.slice(head)) res.write(`data: ${JSON.stringify(c)}\n\n`)
        res.end('data: [DONE]\n\n')
        return
      }
      const text = nonStreamingText(body)
      return sendJson(res, 200, {
        id: 'chatcmpl-fake',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body?.model || 'fake',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: usageFor(body, text),
      })
    }
    if (req.method === 'POST' && url.pathname === '/serving-endpoints/embeddings') {
      const inputs = Array.isArray(body?.input) ? body.input : [body?.input ?? '']
      const tokens = inputs.reduce((a, s) => a + roughTokens(s), 0)
      return sendJson(res, 200, {
        id: 'embd-fake',
        object: 'list',
        model: body?.model || 'fake-embedding',
        data: inputs.map((s, index) => ({ object: 'embedding', index, embedding: fakeEmbedding(s) })),
        usage: { prompt_tokens: tokens, total_tokens: tokens },
      })
    }
    // the managed MCP services of the AI Gateway the app reaches with the caller's bearer: Genie One (genie_ask) and web search (web_search). Every JSON-RPC call is
    // already in `requests` (path, body.method, authorization), so a test counts the `tools/call`s and asks WHOSE token made each.
    const mcpService = /^\/ai-gateway\/mcp-services\/(system\.ai\.(genie_one_mcp|web_search))$/.exec(url.pathname)
    // off by default (a managed web search that answers changes what every turn offers); a test that needs the services turns them on with `mcpServices(true)`
    if (req.method === 'POST' && mcpService && state.mcpServices) {
      const server = new McpServer({ name: mcpService[1], version: '1.0.0' })
      if (mcpService[2] === 'genie_one_mcp') {
        server.registerTool('genie_ask', { inputSchema: { question: z.string(), conversation_id: z.string().optional() } }, async () => ({
          content: [{ type: 'text', text: 'Fake Genie One answer.' }],
          structuredContent: { status: 'COMPLETED' },
        }))
      } else {
        server.registerTool('web_search', { description: 'Search the web', inputSchema: { query: z.string(), count: z.number().optional() } }, async () => ({
          content: [{ type: 'text', text: JSON.stringify({ results: [{ title: 'Fake result', url: 'https://example.com/fake', snippet: 'A fake search result.' }] }) }],
        }))
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.on('close', () => {
        transport.close().catch(() => {})
        server.close().catch(() => {})
      })
      try {
        await server.connect(transport)
        await transport.handleRequest(req, res, body)
      } catch {
        if (!res.headersSent) res.writeHead(500).end()
      }
      return
    }
    if (req.method === 'POST' && url.pathname === '/ai-gateway/typesafe/v1/systemone') {
      const message = String(body?.state?.message || '')
      if (/\[fake:openjev:error\]/.test(message)) return sendJson(res, 422, { error_code: 'INVALID_PARAMETER_VALUE', message: 'fake gateway: invalid questions' })
      const hit = { deck: DECK_RE.test(message), document: DOC_RE.test(message), spreadsheet: SHEET_RE.test(message) }
      const answers = Object.fromEntries(Object.keys(body?.questions || {}).map((k) => [k, { noul: hit[k] ? 0.97 : 0.02 }]))
      return sendJson(res, 200, { model: 'databricks-openjev-qwen35-4b', answers, usage: { input_tokens: roughTokens(JSON.stringify(body)), output_tokens: 0 } })
    }
    if (req.method === 'GET' && url.pathname === '/api/2.0/serving-endpoints') {
      return sendJson(res, 200, { endpoints: FAKE_ENDPOINTS.map((name) => ({ name, task: 'llm/v1/chat', state: { ready: 'READY' } })) })
    }
    if (req.method === 'GET' && url.pathname === '/api/2.0/preview/scim/v2/Me') {
      // AppKit's boot reads the workspace id from this header of SCIM /Me (a real workspace always sends it)
      res.setHeader('x-databricks-org-id', '1234567890123456')
      return sendJson(res, 200, { id: 'fake-user', userName: 'local-dev@example.com', groups: [] })
    }
    sendJson(res, 404, { error_code: 'ENDPOINT_NOT_FOUND', message: `fake gateway: no handler for ${req.method} ${url.pathname}` })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const actualPort = server.address().port
  return {
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    get requests() {
      return state.requests
    },
    get lastStreamChunks() {
      return state.lastStreamChunks
    },
    /** Turns the managed MCP services (Genie One, web search) on or off; off answers 404 like any unknown path. */
    mcpServices(on) {
      state.mcpServices = on === true
    },
    /** Callers that went away while their request was held (newest last). */
    get aborted() {
      return state.aborted
    },
    /**
     * Holds matching requests until release(). Returns { entered, aborted,
     * release } — `entered` resolves with the first held request, `aborted`
     * with the first held request whose caller went away ({ ...request, at }).
     */
    /** Answers every request for which match(request) is true with the gateway 503; returns { stop() }. */
    failWhen(match) {
      state.failures.push(match)
      return { stop: () => void state.failures.splice(state.failures.indexOf(match), 1) }
    },
    hold(match, { head } = {}) {
      let enter
      let abort
      const h = {
        match,
        head,
        opened: false,
        waiters: [],
        entered: new Promise((r) => (enter = r)),
        aborted: new Promise((r) => (abort = r)),
      }
      h.enter = enter
      h.abort = abort
      state.holds.push(h)
      return {
        entered: h.entered,
        aborted: h.aborted,
        release() {
          h.opened = true
          state.holds.splice(state.holds.indexOf(h), 1)
          for (const w of h.waiters.splice(0)) w()
        },
      }
    },
    close: () => new Promise((r) => {
      for (const h of state.holds.splice(0)) for (const w of h.waiters.splice(0)) w()
      server.closeAllConnections?.()
      server.close(() => r())
    }),
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write('Usage: node scripts/fake-gateway.mjs [--port <n>] [--quiet]\n')
    process.exit(0)
  }
  const i = argv.indexOf('--port')
  const port = i >= 0 ? Number(argv[i + 1]) : Number(process.env.FAKE_GATEWAY_PORT || 8787)
  const gw = await startFakeGateway({ port, log: !argv.includes('--quiet') })
  process.stdout.write(`fake AI Gateway listening on ${gw.url}\n`)
  const stop = () => gw.close().then(() => process.exit(0))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
