// Tier 2b: 132 of 576 slides had `vision=failed` because the reply (max_tokens 600) was cut mid-JSON and nothing recovered it. This file pins the fix:
//  - the vision output cap is 1500 and the prompt bounds the reply (<= 5 issues, high first, short `where`, no `description` for low);
//  - a truncated reply keeps the complete issue objects it has (`issues`/`ok` from what parsed); nothing recoverable stays `failed`;
//  - a failed call says WHY with a fixed reason code (timeout | http_status | parse | truncated | other): logged with errTag only (never the reply or the image)
//    and counted in `summary.visionReasons`.
//   node --test server/deckReview.visionReasons.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABRICKS_HOST = 'https://gateway.invalid'
const { createDeckReviewer, reviewDeps, parseVisionIssues, parseVisionReply, summarizeReviews, sealReview, reviewEventOf } = await import('./deckReview.ts')
const { buildVisionMessages } = await import('./deckHtmlPolicy.ts')
const { logger } = await import('./log.ts')

type Loose = any

// ---- the parser ----------------------------------------------------------------------------------------------------------------------------------------------

const ISSUE_A = '{"rule":"contrast","severity":"high","where":"logo no topo"}'
const ISSUE_B = '{"rule":"crowded","severity":"low","where":"rodapé"}'

test('a whole reply parses as before and is not marked recovered', () => {
  const r = parseVisionReply(`{"issues":[${ISSUE_A},${ISSUE_B}]}`)
  assert.equal(r?.recovered, false)
  assert.deepEqual(r?.issues.map((i) => [i.rule, i.severity]), [['contrast', 'high'], ['crowded', 'low']])
  assert.deepEqual(parseVisionReply('{"issues":[]}'), { issues: [], recovered: false })
})

test('a reply cut inside the 3rd issue keeps the 2 complete ones, marked recovered', () => {
  const r = parseVisionReply(`{"issues":[${ISSUE_A},${ISSUE_B},{"rule":"text_over`)
  assert.equal(r?.recovered, true)
  assert.deepEqual(r?.issues.map((i) => i.rule), ['contrast', 'crowded'])
})

test('a cut inside a string value that contains braces and escaped quotes is still cut at the right object', () => {
  const tricky = '{"rule":"text_overlap","severity":"high","where":"caixa \\"} {\\" do meio"}'
  const r = parseVisionReply(`\`\`\`json\n{"issues":[${tricky},{"rule":"misalignment","severity":"low","where":"col {a`)
  assert.equal(r?.recovered, true)
  assert.equal(r?.issues.length, 1)
  assert.equal(r?.issues[0]!.where, 'caixa "} {" do meio')
})

test('a cut with no complete issue object, or no issues array at all, recovers nothing (null)', () => {
  assert.equal(parseVisionReply('{"issues":[{"rule":"contrast","sever'), null)
  assert.equal(parseVisionReply('{"issues":['), null)
  assert.equal(parseVisionReply('Claro! Aqui está a revisão do slide'), null)
  assert.equal(parseVisionReply(''), null)
})

test('unknown rules in a truncated reply are dropped like in a whole one; parseVisionIssues keeps its contract', () => {
  const r = parseVisionReply(`{"issues":[{"rule":"banana","severity":"high"},${ISSUE_B},{"rule":"con`)
  assert.deepEqual(r?.issues.map((i) => i.rule), ['crowded'])
  assert.equal(parseVisionIssues(`{"issues":[${ISSUE_A},{"rule":"con`)?.length, 1)
  assert.equal(parseVisionIssues('nada'), null)
})

test('recovery is linear: a huge hostile reply does not blow up', () => {
  const t0 = Date.now()
  parseVisionReply(`{"issues":[${'{"a":'.repeat(50_000)}`)
  parseVisionReply(`{"issues":[${'"\\'.repeat(100_000)}`)
  assert.ok(Date.now() - t0 < 1500)
})

// ---- the prompt ------------------------------------------------------------------------------------------------------------------------------------------------

test('the vision prompt bounds the reply and keeps the seven rules and the definition of an issue', () => {
  const sys = String(buildVisionMessages('data:image/png;base64,AAAA')[0]!.content)
  assert.match(sys, /no máximo 5 (itens|issues|problemas)/i)
  assert.match(sys, /"high" primeiro|primeiro os "high"|"high" antes/i)
  assert.match(sys, /"where"[^.]*(até|no máximo) 6 palavras/i)
  assert.match(sys, /sem "description"|não inclua "description"/i)
  // what counts as an issue is untouched
  for (const line of [
    '- text_overflow: texto que transborda a caixa, é cortado ou sai do slide.',
    '- contrast: texto de baixo contraste com o fundo, e também um LOGO ou ícone claro sobre fundo claro (ou escuro sobre escuro) que quase não se vê.',
    '"high" = um espectador notaria e o slide ficaria pior; "low" = detalhe.',
  ]) assert.ok(sys.includes(line), line)
})

// ---- the wrapper (createDeckReviewer -> fetch) ---------------------------------------------------------------------------------------------------------------

const SECRET = 'SEGREDO-DO-USUARIO-9931'
const slide = `<section class="slide"><h2>Receita cresceu 12%</h2><p>${SECRET} texto do slide para o checker</p></section>`
const lint = { v: 1, stage: { w: 1280, h: 720 }, findings: [], metrics: { textElements: 3, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 }, contrastIncomplete: 0, ms: 1, work: 1 }
const host = { available: async () => true, close: async () => {}, render: async () => ({ lint, png: Buffer.from('PNGBYTES'), metrics: { queuedMs: 0, renderMs: 1, requestsBlocked: 0 } }) } as Loose

type Reply = { content?: string; finish?: string; status?: number; hang?: boolean }
async function reviewWith(reply: Reply, opts: Loose = {}) {
  const bodies: Loose[] = []
  const logged: string[] = []
  const realFetch = globalThis.fetch
  const realHost = reviewDeps.getHost
  const orig: Record<string, unknown> = {}
  for (const k of ['debug', 'info', 'warn', 'error'] as const) {
    orig[k] = (logger as Loose)[k]
    ;(logger as Loose)[k] = (...a: unknown[]) => logged.push(a.map(String).join(' '))
  }
  globalThis.fetch = (async (_u: unknown, init: Loose) => {
    bodies.push(JSON.parse(String(init.body)))
    if (reply.hang) return new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason)))
    if (reply.status) return new Response(`boom ${SECRET}`, { status: reply.status })
    return new Response(JSON.stringify({ choices: [{ message: { content: reply.content }, finish_reason: reply.finish ?? 'stop' }], usage: { prompt_tokens: 1800, completion_tokens: 600 } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as Loose
  reviewDeps.getHost = async () => host
  const keepAlive = setInterval(() => {}, 1000) // AbortSignal.timeout is unref'd: a hanging stub fetch alone would let the test process exit
  try {
    const r = await createDeckReviewer({ token: 't', model: 'm', env: { DECK_VISUAL_REVIEW: 'full' }, ...opts })
    assert.ok(r)
    const out = await r.reviewSlide(slide, { kind: 'content', headline: 'Receita' } as Loose, 0, () => {})
    return { out, summary: r.summary() as Loose, bodies, logged: logged.join('\n') }
  } finally {
    clearInterval(keepAlive)
    globalThis.fetch = realFetch
    reviewDeps.getHost = realHost
    for (const k of Object.keys(orig)) (logger as Loose)[k] = orig[k]
  }
}

test('the vision request carries max_tokens 1500', async () => {
  const { bodies } = await reviewWith({ content: '{"issues":[]}' })
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0]!.max_tokens, 1500)
})

test('a truncated reply with a complete HIGH issue is `issues`, and no reason is counted as a failure', async () => {
  const { out, summary } = await reviewWith({ content: `{"issues":[${ISSUE_A},{"rule":"crow`, finish: 'length' })
  assert.equal(out.review.vision, 'issues')
  assert.deepEqual(out.review.visionRules, ['contrast'])
  assert.equal(summary.vision.failed, 0)
  assert.equal(summary.visionRecovered, 1)
})

test('a truncated reply is NEVER `ok`: with only LOW complete issues it is `issues` (what was cut is unknown), counted in visionRecovered', async () => {
  const { out, summary } = await reviewWith({ content: `{"issues":[${ISSUE_B},{"rule":"crow`, finish: 'length' })
  assert.equal(out.review.vision, 'issues')
  assert.deepEqual(out.review.visionRules ?? [], [], 'no high issue was seen: no rule is claimed')
  assert.equal(summary.visionRecovered, 1)
  assert.equal(summary.vision.ok, 0)
  assert.equal(summary.vision.failed, 0)
})

test('a recovered LOW issue and a cut HIGH issue is not `ok` (QA r1)', async () => {
  const cutHigh = '{"rule":"contrast","severity":"high","where":"logo","description":"low contrast'
  const { out } = await reviewWith({ content: `{"issues":[${ISSUE_B},${cutHigh}`, finish: 'length' })
  assert.equal(out.review.vision, 'issues')
})

test('a reply that ended by the cap (finish_reason=length) with an issue that parses whole is still not `ok`', async () => {
  const { out, summary } = await reviewWith({ content: `{"issues":[${ISSUE_B}]}`, finish: 'length' })
  assert.equal(out.review.vision, 'issues')
  assert.equal(summary.visionRecovered, 1)
})

test('a complete empty reply that ended normally is `ok`', async () => {
  const { out, summary } = await reviewWith({ content: '{"issues":[]}', finish: 'stop' })
  assert.equal(out.review.vision, 'ok')
  assert.equal('visionRecovered' in summary, false)
})

test('finish_reason length with no usable issue is `failed`, truncated, even when empty JSON parses', async () => {
  const { out, summary } = await reviewWith({ content: '{"issues":[]}', finish: 'length' })
  assert.equal(out.review.vision, 'failed')
  assert.equal(out.review.visionReason, 'truncated')
  assert.equal(summary.visionReasons.truncated, 1)
})

test('structurally truncated reply with no usable issue is `failed`, truncated even if finish_reason is stop', async () => {
  const { out, summary } = await reviewWith({ content: '{"issues":[{"rule":"contrast","severity":"high"', finish: 'stop' })
  assert.equal(out.review.vision, 'failed')
  assert.equal(out.review.visionReason, 'truncated')
  assert.equal(summary.visionReasons.truncated, 1)
})

test('prose with no issues array stays `parse`, also when it ends by `stop`', async () => {
  const { out } = await reviewWith({ content: 'Não consigo analisar a imagem {', finish: 'stop' })
  assert.equal(out.review.visionReason, 'parse')
})

test('a cut reply whose only complete objects are unknown rules recovers nothing: `failed`, truncated', async () => {
  const { out } = await reviewWith({ content: '{"issues":[{"rule":"banana","severity":"high"},{"rule":"con', finish: 'length' })
  assert.equal(out.review.vision, 'failed')
  assert.equal(out.review.visionReason, 'truncated')
})

test('a recovered reply stays `issues` even when its high issue was fixed (the cut part was never seen)', async () => {
  const { reviewSlide, createBudget, DEFAULT_LIMITS } = await import('./deckReview.ts')
  const html = '<section class="slide"><h2>Receita cresceu 12%</h2><p>Meta de 2026 em 3 regiões</p><p>Margem estável e caixa saudável</p></section>'
  const out = await reviewSlide({ html, brief: { kind: 'content', headline: 'Receita cresceu 12%' } as Loose, index: 0 }, {
    host,
    fix: async () => ({ html: html.replace('<h2>', '<h2 style="font-size:30px">'), usage: null }),
    vision: async () => ({ issues: [{ rule: 'contrast', severity: 'high' }], recovered: true, usage: null }),
    budget: createBudget({ ...DEFAULT_LIMITS }),
    signal: new AbortController().signal,
    mode: 'full',
    emit: () => {},
  } as Loose)
  assert.equal(out.review.vision, 'issues')
  assert.deepEqual(out.review.visionRules, ['contrast'])
})

test('nothing recoverable + finish_reason length: `failed`, reason truncated', async () => {
  const { out, summary } = await reviewWith({ content: '{"issues":[{"rule":"cont', finish: 'length' })
  assert.equal(out.review.vision, 'failed')
  assert.equal(out.review.visionReason, 'truncated')
  assert.equal(summary.visionReasons.truncated, 1)
})

test('nothing recoverable, finish_reason stop: `failed`, reason parse', async () => {
  const { out, summary } = await reviewWith({ content: 'Não consigo analisar a imagem.' })
  assert.equal(out.review.vision, 'failed')
  assert.equal(out.review.visionReason, 'parse')
  assert.equal(summary.visionReasons.parse, 1)
})

test('a gateway 429/500: `failed`, reason http_status', async () => {
  for (const status of [429, 500]) {
    const { out, summary } = await reviewWith({ status })
    assert.equal(out.review.vision, 'failed')
    assert.equal(out.review.visionReason, 'http_status')
    assert.equal(summary.visionReasons.http_status, 1)
  }
})

test('a call past its timeout: `failed`, reason timeout (the deck is not cancelled)', async () => {
  const { out, summary } = await reviewWith({ hang: true }, { visionTimeoutMs: 30 })
  assert.equal(out.review.vision, 'failed')
  assert.equal(out.review.visionReason, 'timeout')
  assert.equal(summary.visionReasons.timeout, 1)
})

test('the failure log carries the fixed reason code only: never the reply, the slide text or the image', async () => {
  for (const reply of [{ content: `${SECRET} {"issues":[{"rule":"cont`, finish: 'length' }, { status: 500 }, { content: `${SECRET} sem json` }]) {
    const { logged } = await reviewWith(reply)
    assert.match(logged, /vision/i)
    assert.match(logged, /reason=(truncated|http_status|parse)/)
    assert.ok(!logged.includes(SECRET), logged)
    assert.ok(!logged.includes(Buffer.from('PNGBYTES').toString('base64')), 'no image')
  }
})

// ---- the summary ---------------------------------------------------------------------------------------------------------------------------------------------

const rev = (index: number, over: Loose = {}) => ({ index, outcome: 'passed', before: {}, after: {}, vision: 'ok', fixCalls: 0, renderMs: 1, ...over })

test('summarizeReviews zero-fills visionReasons, counts each failed slide once under its reason, and counts recovered replies', () => {
  const s = summarizeReviews([rev(0), rev(1, { vision: 'failed', visionReason: 'truncated' }), rev(2, { vision: 'failed', visionReason: 'truncated' }), rev(3, { vision: 'failed', visionReason: 'timeout' }), rev(4, { vision: 'failed' }), rev(5, { visionRecovered: true }), rev(6, { vision: 'skipped' })] as Loose, 'full') as Loose
  assert.deepEqual(s.visionReasons, { timeout: 1, http_status: 0, parse: 0, truncated: 2, other: 1 })
  assert.equal(s.visionRecovered, 1)
  assert.equal(s.vision.failed, 4)
})

test('a review with no failure still says zero; a summary without vision counts stays without reasons', () => {
  const s = summarizeReviews([rev(0)] as Loose, 'full') as Loose
  assert.deepEqual(s.visionReasons, { timeout: 0, http_status: 0, parse: 0, truncated: 0, other: 0 })
  assert.equal('visionRecovered' in s, false, 'absent when none')
  const lintOnly = summarizeReviews([rev(0, { vision: 'skipped' })] as Loose, 'off') as Loose
  assert.equal('visionReasons' in lintOnly, false)
})

test('sealReview keeps only known reason keys with non-negative integers', () => {
  const sealed = sealReview({ checked: 1, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'full', vision: { ok: 0, issues: 0, skipped: 0, failed: 1 }, visionReasons: { timeout: 2.5, parse: -1, truncated: 3, evil: 9 }, visionRecovered: 'x' } as Loose) as Loose
  assert.deepEqual(sealed.visionReasons, { timeout: 0, http_status: 0, parse: 0, truncated: 3, other: 0 })
  assert.equal('visionRecovered' in sealed, false)
})

test('the terminal slide event carries a known reason only', () => {
  assert.equal(reviewEventOf(1, 'passed', { vision: 'failed', visionReason: 'truncated' }).visionReason, 'truncated')
  assert.equal('visionReason' in reviewEventOf(1, 'passed', { vision: 'failed', visionReason: '<script>' }), false)
})
