#!/usr/bin/env node
// Chart eval (design-charts §R.8 CH9): does the MODEL pick a chart that fits the data and the request (ADR-C9, D39)? It is a judgment harness over the live
// AI Gateway, never a CI gate (cost) and never a unit test of the model.
//
//   node scripts/chart-eval.mjs --profile fe-vm-lojinha-do-tio-pedro [--model databricks-claude-sonnet-5-5] [--runs 3] [--cases id,id] [--out DIR] [--label before]
//   node scripts/chart-eval.mjs --dry            # fixtures + prompts only: no gateway, no token
//
// What it exercises is the real code of a turn, not a copy of it: the system text comes from buildBlocksInstruction (CHART_POLICY + CHART_SKILL + the candidate
// descriptors), the answer goes through extractPrismBlocks (the validator, the dedupe, the table fallback) and an edit through the real update_chart tool
// definition and applyChartEdit. Cases: scripts/fixtures/chart-eval/*.json (see `Case` below). The score is six rates (TARGETS), printed and written as
// results.json plus report.md in --out. The token is the CLI's (`databricks auth token`), read into memory and never printed or written.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, 'fixtures', 'chart-eval')
const PROFILE = 'fe-vm-lojinha-do-tio-pedro' // the only profile this eval may use (brief)
const DEFAULT_MODEL = 'databricks-claude-sonnet-5-5'

/** The judgment targets of the brief (rates over all runs of the cases each one applies to). */
export const TARGETS = {
  valid: 0.98,
  typeAcceptable: 0.9,
  explicitHonored: 0.95,
  restraint: 0.9,
  story: 0.7,
  editsDataIdentical: 1,
}

import { chartDataSignature } from '../shared/chartSpecValidate.ts'

const isRec = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
// the canonical signature of a spec's data, whatever its type or format (shared/chartSpecValidate.ts)
const dataSignature = (spec) => chartDataSignature({ ...spec, type: 'bar' })

// ---- fixtures -----------------------------------------------------------------------------------------------------------------------------
/** @typedef {{id:string,lang:string,tags?:string[],prompt:string,inline?:string,rows?:object[],acceptable?:string[],avoid?:string[],basic?:boolean,story?:boolean,
 *   explicit?:{honor?:string[],avoid?:string[]},edit?:{title:string,type:string,stored:object,expect:object[]}}} Case */
export function loadCases(dir = FIXTURES) {
  const out = []
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) out.push(...JSON.parse(readFileSync(join(dir, f), 'utf8')))
  return out
}

// ---- scoring (pure) -------------------------------------------------------------------------------------------------------------------------
const getPath = (o, path) => path.split('.').reduce((v, k) => (isRec(v) ? v[k] : undefined), o)

/** Does the spec carry a y2 axis (an axis block or a series on it)? */
export function usesY2(spec) {
  const f = isRec(spec?.format) ? spec.format : {}
  if (isRec(f.axes) && f.axes.y2 !== undefined) return true
  return Array.isArray(f.series) && f.series.some((s) => isRec(s) && s.axis === 'y2')
}
export const annotationCount = (spec) => (Array.isArray(spec?.format?.annotations) ? spec.format.annotations.length : 0)
/** A highlight (a series or points picked out) or at least one annotation: the chart makes an argument. */
export function hasStoryDevice(spec) {
  const h = spec?.format?.highlight
  const highlighted = isRec(h) && ((Array.isArray(h.series) && h.series.length > 0) || (Array.isArray(h.points) && h.points.length > 0))
  return highlighted || annotationCount(spec) > 0
}

/** One chart answer scored against its case. `chart` is the first chart block the app would store (or null when there is none). */
export function scoreChart(c, chart) {
  const spec = chart && !chart.fatal && isRec(chart.spec) ? chart.spec : null
  const type = spec ? String(spec.type) : null
  const r = { valid: !!spec, type, typeAcceptable: !!type && (c.acceptable || []).includes(type) && !(c.avoid || []).includes(type) }
  if (c.explicit) {
    const honor = c.explicit.honor, avoid = c.explicit.avoid
    r.explicitHonored = !!type && (!honor || honor.includes(type)) && (!avoid || !avoid.includes(type))
  }
  if (c.basic) r.restraint = !spec || (annotationCount(spec) <= 1 && !usesY2(spec))
  if (c.story) r.story = !!spec && hasStoryDevice(spec)
  return r
}

/** An edit answer: did the model call update_chart on the stored chart, was the result accepted (so the data is the stored data), and does it show what was asked? */
export function scoreEdit(c, toolCalls, text, apply) {
  const calls = (toolCalls || []).filter((t) => t?.function?.name === 'update_chart')
  const r = { valid: false, called: calls.length > 0, dataIdentical: false, asked: false, type: null }
  if (!calls.length) return r
  let args
  try {
    args = JSON.parse(calls[0].function.arguments || '{}')
  } catch {
    return r
  }
  const rewroteData = /```\s*prism-block/i.test(text || '') || isRec(args) && 'data' in args
  const { chart_id, ...edit } = isRec(args) ? args : {}
  r.chartIdOk = chart_id === c.edit.chartId
  const res = apply(c.edit.stored, edit)
  r.valid = !!res.ok && r.chartIdOk
  r.dataIdentical = !!res.ok && !rewroteData && dataSignature(res.spec) === dataSignature(c.edit.stored)
  if (res.ok) {
    r.type = res.spec.type
    r.asked = c.edit.expect.every((e) => {
      const v = e.path === 'format' ? res.spec.format : getPath(res.spec, e.path)
      if ('equals' in e) return v === e.equals
      if ('oneOf' in e) return e.oneOf.includes(v)
      if ('contains' in e) return JSON.stringify(v ?? '').includes(e.contains)
      if (e.exists) return v !== undefined && v !== null
      return false
    })
  } else r.issues = (res.issues || []).map((i) => i.code)
  return r
}

const rate = (rows, key) => {
  const sel = rows.filter((r) => r[key] !== undefined)
  return sel.length ? { n: sel.length, pass: sel.filter((r) => r[key]).length, rate: sel.filter((r) => r[key]).length / sel.length } : null
}

/** The six headline numbers over every run. Chart rows score valid/type/explicit/restraint/story; edit rows add valid + dataIdentical. */
export function summarize(rows) {
  const charts = rows.filter((r) => !r.isEdit)
  const edits = rows.filter((r) => r.isEdit)
  return {
    valid: rate([...charts, ...edits], 'valid'),
    typeAcceptable: rate(charts, 'typeAcceptable'),
    explicitHonored: rate(charts, 'explicitHonored'),
    restraint: rate(charts, 'restraint'),
    story: rate(charts, 'story'),
    editsDataIdentical: rate(edits, 'dataIdentical'),
    editsAsked: rate(edits, 'asked'),
  }
}
export const meets = (summary) => Object.fromEntries(Object.entries(TARGETS).map(([k, t]) => [k, summary[k] ? summary[k].rate >= t : null]))

// ---- the turn -----------------------------------------------------------------------------------------------------------------------------
const BASE_SYSTEM = {
  pt: 'Você é o AI Prism, um assistente de dados dentro de um chat. Responda em português do Brasil, de forma curta e direta.',
  en: 'You are AI Prism, a data assistant inside a chat. Answer in English, briefly and directly.',
  es: 'Eres AI Prism, un asistente de datos dentro de un chat. Responde en español, de forma breve y directa.',
}

function userText(c) {
  return c.inline ? `${c.prompt}\n\n${c.inline}` : c.prompt
}

/** The candidates of a case with `rows` (what an attached sheet gives the model: descriptors only, never the values). */
async function candidatesOf(c) {
  if (!c.rows) return []
  const { chartCandidatesFromRows } = await import('../server/domains/chat/analysis.ts')
  // the turn's own allocation (server/chartCandidateIds.ts, used by server/domains/chat/turn.ts): one session counter, arrival order
  const { allocateCandidateIds } = await import('../server/chartCandidateIds.ts')
  const state = { nextId: 1, items: [] }
  allocateCandidateIds(state, chartCandidatesFromRows(`${c.id}.csv`, c.rows))
  return state.items
}

async function buildTurn(c) {
  const { buildBlocksInstruction } = await import('../server/domains/chat/blocks.ts')
  const candidates = await candidatesOf(c)
  const system = `${BASE_SYSTEM[c.lang] || BASE_SYSTEM.en}${buildBlocksInstruction(candidates, null, { chart: true, deck: false, spreadsheet: false })}`
  if (!c.edit) return { candidates, messages: [{ role: 'system', content: system }, { role: 'user', content: userText(c) }], tools: undefined }
  const { artifactToolDefs } = await import('../server/domains/artifacts/artifactTools.ts')
  c.edit.chartId = 'c:1:0'
  const tools = artifactToolDefs({ known: { chart: [{ id: c.edit.chartId, title: c.edit.title, type: c.edit.type }] } }).map((t) => t.def)
  const intro = { pt: 'Gere um gráfico com estes dados.', en: 'Chart this data.', es: 'Haz un gráfico con estos datos.' }[c.lang] || 'Chart this data.'
  const done = { pt: `Aqui está o gráfico "${c.edit.title}".`, en: `Here is the chart "${c.edit.title}".`, es: `Aquí está el gráfico "${c.edit.title}".` }[c.lang]
  return { candidates, messages: [{ role: 'system', content: system }, { role: 'user', content: intro }, { role: 'assistant', content: done }, { role: 'user', content: c.prompt }], tools }
}

function gatewayAuth(profile) {
  const run = (...args) => JSON.parse(execFileSync('databricks', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
  const host = run('auth', 'env', '--profile', profile)?.env?.DATABRICKS_HOST
  const token = run('auth', 'token', '--profile', profile)?.access_token
  if (!host || !token) throw new Error(`no host/token for profile ${profile}`)
  return { host, token }
}

async function runOnce(c, turn, { token, model }) {
  const { streamChat } = await import('../server/llm.ts')
  let text = ''
  let toolCalls = null
  let usage = null
  for await (const ch of streamChat(token, model, turn.messages, { maxTokens: 4096, ...(turn.tools ? { tools: turn.tools } : {}) })) {
    if (ch.delta) text += ch.delta
    if (ch.toolCalls) toolCalls = ch.toolCalls
    if (ch.usage) usage = ch.usage
  }
  return { text, toolCalls, usage }
}

async function scoreRun(c, turn, out) {
  if (c.edit) {
    const { applyChartEdit } = await import('../server/chartTools.ts')
    return { isEdit: true, ...scoreEdit(c, out.toolCalls, out.text, applyChartEdit) }
  }
  const { extractPrismBlocks } = await import('../server/domains/chat/blocks.ts')
  const blocks = extractPrismBlocks(out.text, turn.candidates).blocks.filter((b) => b?.type === 'chart')
  const s = scoreChart(c, blocks[0] || null)
  const spec = blocks[0]?.spec
  return { isEdit: false, ...s, charts: blocks.length, annotations: annotationCount(spec), y2: usesY2(spec), device: hasStoryDevice(spec), fatal: !!blocks[0]?.fatal }
}

async function withRetry(fn) {
  for (let a = 0; ; a++) {
    try {
      return await fn()
    } catch (e) {
      if (a >= 2) throw e
      await new Promise((r) => setTimeout(r, 1500 * (a + 1)))
    }
  }
}

// ---- report -------------------------------------------------------------------------------------------------------------------------------
const pct = (r) => (r ? `${(r.rate * 100).toFixed(1)}% (${r.pass}/${r.n})` : 'n/a')
export function reportMarkdown({ label, model, runs, results, usage, price }) {
  const rows = results.flatMap((r) => r.runs)
  const s = summarize(rows)
  const ok = meets(s)
  const mark = (k) => (ok[k] === null ? '–' : ok[k] ? 'met' : 'MISS')
  const cost = (usage.prompt * price.in + usage.completion * price.out) / 1e6
  const lines = [
    `## ${label}`,
    '',
    `Model \`${model}\`, ${results.length} cases x ${runs} runs. Tokens: ${usage.prompt} in, ${usage.completion} out; estimated cost USD ${cost.toFixed(2)} (list price ${price.in}/${price.out} per 1M).`,
    '',
    '| Metric | Target | Result | |',
    '|---|---|---|---|',
    ...Object.entries(TARGETS).map(([k, t]) => `| ${k} | >= ${(t * 100).toFixed(0)}% | ${pct(s[k])} | ${mark(k)} |`),
    `| editsAsked (info) | – | ${pct(s.editsAsked)} | – |`,
    '',
    '| Case | Tags | Types chosen (per run) | valid | type ok | extra |',
    '|---|---|---|---|---|---|',
  ]
  for (const { c, runs: rs } of results) {
    const types = rs.map((r) => r.type || (r.isEdit ? (r.called ? 'edit-refused' : 'no-call') : r.fatal ? 'table' : 'none')).join(' / ')
    const n = (k) => rs.filter((r) => r[k]).length
    const extra = c.edit
      ? `asked ${n('asked')}/${rs.length}, data ${n('dataIdentical')}/${rs.length}`
      : [c.basic ? `restraint ${n('restraint')}/${rs.length}` : '', c.story ? `story ${n('story')}/${rs.length}` : '', c.explicit ? `explicit ${n('explicitHonored')}/${rs.length}` : ''].filter(Boolean).join(', ')
    lines.push(`| ${c.id} | ${(c.tags || []).join(',')} | ${types} | ${n('valid')}/${rs.length} | ${c.edit ? '–' : `${n('typeAcceptable')}/${rs.length}`} | ${extra} |`)
  }
  return lines.join('\n') + '\n'
}

// ---- main -----------------------------------------------------------------------------------------------------------------------------------
async function main() {
  const argv = process.argv.slice(2)
  const flag = (n, d) => {
    const i = argv.indexOf(`--${n}`)
    return i >= 0 ? argv[i + 1] : d
  }
  const dry = argv.includes('--dry')
  const runs = Number(flag('runs', '3'))
  const model = flag('model', DEFAULT_MODEL)
  const label = flag('label', 'eval')
  const out = flag('out', join(HERE, '..', 'chart-eval-out'))
  const only = flag('cases', '')
  let cases = loadCases()
  if (only) cases = cases.filter((c) => only.split(',').includes(c.id))
  if (cases.length > 24 || runs > 3) throw new Error('budget: at most 24 cases x 3 runs per pass')

  if (dry) {
    for (const c of cases) {
      const t = await buildTurn(c)
      const chars = t.messages.reduce((n, m) => n + String(m.content).length, 0)
      console.log(`${c.id}: ${c.edit ? 'edit' : t.candidates.length ? `${t.candidates.length} candidates` : 'inline'}, ~${Math.ceil(chars / 4)} prompt tokens`)
    }
    return
  }
  if (flag('profile') !== PROFILE) throw new Error(`--profile ${PROFILE} is required (the only profile this eval may use)`)
  const { host, token } = gatewayAuth(PROFILE)
  process.env.DATABRICKS_HOST = host
  const { modelById } = await import('../server/llm.ts')
  const info = modelById(model)
  const usage = { prompt: 0, completion: 0 }
  const results = []
  let next = 0
  const jobs = cases.flatMap((c) => Array.from({ length: runs }, (_, i) => ({ c, i })))
  const slots = new Map(cases.map((c) => [c.id, []]))
  const worker = async () => {
    while (next < jobs.length) {
      const { c, i } = jobs[next++]
      const turn = await buildTurn(c)
      const o = await withRetry(() => runOnce(c, turn, { token, model }))
      usage.prompt += o.usage?.prompt_tokens || 0
      usage.completion += o.usage?.completion_tokens || 0
      const scored = await scoreRun(c, turn, o)
      slots.get(c.id)[i] = { ...scored, sample: c.edit ? JSON.stringify(o.toolCalls?.[0]?.function || null).slice(0, 600) : o.text.slice(0, 1200) }
      process.stderr.write('.')
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  process.stderr.write('\n')
  for (const c of cases) results.push({ c: { id: c.id, tags: c.tags, basic: c.basic, story: c.story, explicit: c.explicit, edit: c.edit && { title: c.edit.title }, acceptable: c.acceptable }, runs: slots.get(c.id) })
  mkdirSync(out, { recursive: true })
  const md = reportMarkdown({ label, model, runs, results, usage, price: { in: info.in ?? 0, out: info.out ?? 0 } })
  writeFileSync(join(out, `${label}.results.json`), JSON.stringify({ label, model, runs, usage, results }, null, 1))
  writeFileSync(join(out, `${label}.md`), md)
  console.log(md)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(String(e?.message || e).replace(/(dapi|eyJ)[A-Za-z0-9._-]+/g, '$1…'))
    process.exit(1)
  })
}
