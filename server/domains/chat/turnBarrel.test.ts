// RS-13: turn.ts is the public barrel of domains/chat/turn/. The split is a move, not a rewrite:
//   - the barrel exposes exactly the names it exposed before the split (snapshot below, taken from the pre-split module);
//   - the modules of turn/ import each other without cycles (a cycle would make load order, and the barrel's side effects, fragile).
//   node --test server/domains/chat/turnBarrel.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TURN_DIR = path.join(HERE, 'turn')

// Object.keys(await import('./turn.ts')).sort() at the commit before the split (base 6ac6bacb).
const PRE_SPLIT_EXPORTS = [
  'applyBlocksDroppedNotice', 'applyImageFallbackNotice', 'applyOfflineNotice', 'applyToolPolicyNotice', 'attachImagesToLastUserTurn',
  'attachmentsOf', 'awaitSessionDrain', 'createTurnCancel', 'default', 'refusalCharge', 'registerTurnCompletionHook',
  'registerTurnContextProvider', 'resolveTurnImageChoice', 'resolveTurnImageModel', 'runTurnHeadless', 'startScheduledTurn',
  'toolCallLabel', 'turnDeps', 'userSide', 'userSideEvidence',
]

test('the barrel exports exactly the pre-split names, and the default is registerTurnRoutes', async () => {
  const turn: any = await import('./turn.ts')
  assert.deepEqual(Object.keys(turn).sort(), PRE_SPLIT_EXPORTS)
  assert.equal(typeof turn.default, 'function')
  assert.equal(turn.default.name, 'registerTurnRoutes')
})

test('the modules of turn/ form an acyclic import graph', () => {
  const files = fs.readdirSync(TURN_DIR).filter((f) => f.endsWith('.ts') && !/\.test\./.test(f)).sort()
  assert.ok(files.length >= 15, 'the split modules are there')
  const graph = new Map<string, string[]>()
  for (const f of files) {
    const src = fs.readFileSync(path.join(TURN_DIR, f), 'utf8')
    graph.set(f, [...src.matchAll(/from '\.\/([A-Za-z]+\.ts)'/g)].map((m) => m[1]!))
  }
  const state = new Map<string, 1 | 2>() // 1 = on the DFS stack, 2 = done
  const cycle: string[] = []
  const visit = (f: string, stack: string[]): boolean => {
    if (state.get(f) === 2) return false
    if (state.get(f) === 1) { cycle.push(...stack.slice(stack.indexOf(f)), f); return true }
    state.set(f, 1)
    for (const d of graph.get(f) ?? []) if (visit(d, [...stack, f])) return true
    state.set(f, 2)
    return false
  }
  for (const f of files) if (visit(f, [])) break
  assert.deepEqual(cycle, [], `import cycle: ${cycle.join(' -> ')}`)
  for (const [f, deps] of graph) for (const d of deps) assert.ok(graph.has(d), `${f} imports ${d}, which does not exist`)
})

test('nothing in turn/ imports the barrel (the barrel depends on turn/, never the reverse)', () => {
  for (const f of fs.readdirSync(TURN_DIR).filter((x) => x.endsWith('.ts'))) assert.doesNotMatch(fs.readFileSync(path.join(TURN_DIR, f), 'utf8'), /from '\.\.\/turn\.ts'/, f)
})
