#!/usr/bin/env node
// Probes which catalog chat models accept a reasoning-effort parameter through the
// AI Gateway (OpenAI-compatible chat/completions), and records the answer so the
// `reasoning` catalog flag in server/llm.js is set from evidence, never guessed.
//
//   node scripts/probe/reasoning-effort.mjs --profile <databricks-cli-profile> \
//        [--models id1,id2] [--shape openai|anthropic|gemini|auto] [--out file.json]
//
// For each chat model it sends ONE tiny request per level (max_tokens 1024, no tools, no
// stream); every candidate body is sent as labelled and recorded in the row as `sent` (the
// reasoning fields only):
//   all:       control (field omitted; for anthropic this IS the "omit thinking" candidate),
//              invalid (negative control)
//   openai:    none = reasoning_effort:'none', minimal
//   anthropic: effort-none = thinking adaptive + output_config.effort:'none', thinking-disabled,
//              between-tools = thinking:{type:'between_tools'}, low (the thinking-on comparator)
// `--levels a,b`
// overrides the list (e.g. `--levels low,medium,high` re-runs the original W3-7 probe). By
// default only models with a catalog `reasoning` flag are probed; `--models` picks others.
// It writes { model, shape, level, accepted, status, usage, reasoningTokens, hasReasoning,
// costUsd, error } rows to the
// JSON file (default: ./reasoning-effort-probe.json: pass --out to keep it outside
// the repo). Only serving-endpoint chat/completions calls are made; nothing in the
// workspace is created, changed or deleted. The token comes from
// `databricks auth token` and is never printed or written.
//
// Run by hand, never in CI (it needs a workspace and spends a few cents).
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { MODELS, REASONING_LEVELS, reasoningFields } from '../../server/llm.ts'

const args = process.argv.slice(2)
const arg = (name, def) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : def
}
const profile = arg('profile')
if (!profile) {
  console.error('usage: reasoning-effort.mjs --profile <name> [--models a,b] [--shape auto|openai|anthropic|anthropic-budget|gemini] [--out file.json]')
  process.exit(2)
}
const out = arg('out', 'reasoning-effort-probe.json')
const shapeArg = arg('shape', 'auto')
const wanted = arg('models') ? new Set(arg('models').split(',')) : null
const levelsArg = arg('levels') ? arg('levels').split(',') : null

// provider → the body shape tried first in `auto` mode
const AUTO_SHAPE = { Anthropic: 'anthropic', Google: 'gemini' }
const shapeFor = (m) => (shapeArg === 'auto' ? m.reasoning?.param || AUTO_SHAPE[m.provider] || 'openai' : shapeArg)

const cli = (a) => JSON.parse(execFileSync('databricks', [...a, '--profile', profile, '-o', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
const token = cli(['auth', 'token']).access_token
let host = cli(['auth', 'env']).env?.DATABRICKS_HOST || ''
if (!token || !host) {
  console.error('could not resolve a token/host for that profile (databricks auth login -p <profile>)')
  process.exit(1)
}
if (!host.startsWith('http')) host = `https://${host}`
const url = `${host.replace(/\/$/, '')}/serving-endpoints/chat/completions`

// a question that needs real multi-step reasoning, so the usage block can show whether a level changed anything
const PROMPT = 'How many prime numbers are there between 1000 and 1100? Reply with just the number.'

async function call(model, extra, price) {
  const body = { model, messages: [{ role: 'user', content: PROMPT }], max_tokens: 1024, ...extra }
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  const msg = json?.choices?.[0]?.message
  const parts = Array.isArray(msg?.content) ? msg.content : []
  const usage = res.ok ? json?.usage ?? null : null
  return {
    accepted: res.ok,
    status: res.status,
    usage,
    reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? null,
    hasReasoning: !!(msg?.reasoning_content || msg?.reasoning || parts.some((p) => p?.type === 'reasoning' || p?.type === 'thinking')),
    // catalog prices are per 1M tokens: this is the price-list cost of the call, not a bill
    costUsd: usage ? ((usage.prompt_tokens || 0) * (price?.in || 0) + (usage.completion_tokens || 0) * (price?.out || 0)) / 1e6 : 0,
    error: res.ok ? null : text.replace(/\s+/g, ' ').slice(0, 300),
  }
}

const rows = []
const levelsFor = (shape) => {
  if (levelsArg) return [null, ...levelsArg, 'invalid']
  const l = [null]
  if (shape === 'openai') l.push('none', 'minimal')
  else if (shape === 'anthropic') l.push('effort-none', 'thinking-disabled', 'between-tools', 'low')
  else l.push('none')
  return [...l, 'invalid']
}
const fieldsFor = (shape, level, maxOut) => {
  if (!level) return {}
  if (level === 'invalid') return reasoningFields(shape, '__invalid__', maxOut)
  if (level === 'thinking-disabled') return { thinking: { type: 'disabled' } }
  if (level === 'between-tools') return { thinking: { type: 'between_tools' } }
  if (level === 'minimal') return { reasoning_effort: 'minimal' }
  if (level === 'effort-none') return { thinking: { type: 'adaptive' }, output_config: { effort: 'none' } }
  if (level === 'none') return { reasoning_effort: 'none' }
  return reasoningFields(shape, level, maxOut)
}
let calls = 0
let spend = 0
for (const m of MODELS.filter((x) => (x.modality || 'chat') === 'chat' && (wanted ? wanted.has(x.id) : !!x.reasoning))) {
  const shape = shapeFor(m)
  // `invalid` is the negative control: an endpoint that validates the field rejects it, so its
  // acceptance of the real levels is meaningful; one that accepts it is ignoring the field
  for (const level of levelsFor(shape)) {
    const sent = fieldsFor(shape, level, m.maxOut)
    const r = await call(m.id, sent, m).catch((e) => ({ accepted: false, status: 0, usage: null, reasoningTokens: null, hasReasoning: false, costUsd: 0, error: String(e.message).slice(0, 300) }))
    calls++
    spend += r.costUsd
    rows.push({ model: m.id, provider: m.provider, shape, level: level || 'control', sent, ...r })
    console.log(`${m.id.padEnd(34)} ${shape.padEnd(9)} ${(level || 'control').padEnd(17)} ${r.accepted ? 'ACCEPT' : `REJECT ${r.status}`} reasoning_tokens=${r.reasoningTokens ?? '-'}`)
  }
}
console.log(`calls=${calls} list-price spend=US$${spend.toFixed(4)}`)
writeFileSync(out, JSON.stringify({ probedAt: new Date().toISOString(), calls, listPriceSpendUsd: Number(spend.toFixed(4)), rows }, null, 2) + '\n')
console.log(`wrote ${rows.length} rows to ${out}`)
