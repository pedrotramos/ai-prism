// C-06: whether a write MCP call may WAIT for a person is decided by how the turn started (`interactive`), never by the identity it runs as.
// Every place that builds a turn context must say so out loud, and every caller of the tool loop must be known, so a new starter (a scheduler, a
// webhook, an agent runner) cannot silently inherit "a person is here". An absent flag already fails closed in the loop; this test makes the choice visible.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]))
const sources = walk(SERVER).filter((f) => /\.(ts|js)$/.test(f) && !/\.test\./.test(f))

test('every prepareTurn call states `interactive`; only the three chat routes say true', () => {
  // RS-13: the turn body is split across domains/chat/turn/*.ts: every starter is searched in all of them
  const turnDir = path.join(SERVER, 'domains/chat/turn')
  const src = fs.readdirSync(turnDir).filter((f) => f.endsWith('.ts')).sort().map((f) => fs.readFileSync(path.join(turnDir, f), 'utf8')).join('\n')
  // each call's argument block, read up to its closing `})` on the same nesting level
  const blocks: string[] = []
  for (const m of src.matchAll(/await prepareTurn\(\{/g)) {
    let depth = 1, i = (m.index as number) + m[0].length
    for (; i < src.length && depth > 0; i++) depth += src[i] === '{' ? 1 : src[i] === '}' ? -1 : 0
    blocks.push(src.slice(m.index as number, i))
  }
  assert.equal(blocks.length, 5, 'chat, continue, regenerate, startScheduledTurn, runTurnHeadless: a new starter must be added here on purpose')
  const states = blocks.map((b) => /\binteractive:\s*(true|false)\b/.exec(b)?.[1] ?? 'MISSING')
  assert.deepEqual(states.filter((x) => x === 'MISSING'), [], 'a turn starter did not set `interactive`')
  assert.equal(states.filter((x) => x === 'true').length, 3, 'exactly chat, continue and regenerate are interactive')
  for (const route of ['chat', 'continue', 'regenerate']) {
    const b = blocks.find((x) => x.includes(`route: '${route}'`) && x.includes('interactive: true'))
    assert.ok(b, `the ${route} route is interactive`)
  }
})

test('the tool loop has no caller outside turn/ (per-turn flag) and the agent graph node (delegated gate)', () => {
  const callers = sources.filter((f) => /\brunModelToolLoop\(/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(SERVER, f).split(path.sep).join('/')).sort()
  assert.deepEqual(callers, ['domains/agents/agentFlow/agentNode.ts', 'domains/chat/modelToolLoop.ts', 'domains/chat/turn/engine.ts'])
  assert.match(fs.readFileSync(path.join(SERVER, 'domains/agents/agentFlow/agentNode.ts'), 'utf8'), /mcpWriteGate:\s*'delegated'/)
})

test('the loop refuses by the flag alone: identity is not consulted', () => {
  const src = fs.readFileSync(path.join(SERVER, 'domains/chat/modelToolLoop.ts'), 'utf8')
  assert.match(src, /interactive !== true\) throw new McpWriteRefused\('mcp_write_headless'/)
  assert.doesNotMatch(src, /currentRunAs/)
})
