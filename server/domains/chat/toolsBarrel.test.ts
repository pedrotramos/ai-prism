// RS-14: `domains/chat/tools.ts` is a barrel over `domains/chat/tools/*`. The public surface must not drift, the split files must not import each
// other in a cycle, and the barrel stays the only entry point (nothing outside tools/ reaches into the split files).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIR = path.join(HERE, 'tools')

// The export names of tools.ts before the split (captured from origin/dev at 6ac6bacb).
const EXPECTED = [
  'GENIE_ONE_TOOL_FN_NAME', 'IMAGE_TOOL_FN_NAME', 'McpCallUncertain', 'PYTHON_TOOL_FN_NAME', 'SOURCE_TOOL_KINDS', 'TOOL_GROUP_KEYS',
  'WEB_FETCH_TOOL_FN_NAME', 'WEB_SEARCH_TOOL_FN_NAME', 'buildToolDefs', 'canonicalRefKind', 'ensureBuiltinPythonTool', 'explorerUrlFor',
  'generateImageStaged', 'genieAssetSeeds', 'genieOneSeeds', 'genieSpaceSeeds', 'invokeTool', 'mcpSourceSeeds', 'quoteIdent',
  'resolveUcFunctionRef', 'resolveUcFunctionRefCached', 'searchUcFunctions', 'ucFunctionSourceSeeds', 'vectorSourceSeeds', 'webFetchSourceSeeds',
]

test('tools.ts barrel exports exactly the pre-split names and no default', async () => {
  const mod = await import('./tools.ts')
  assert.deepEqual(Object.keys(mod).sort(), [...EXPECTED].sort())
  assert.equal('default' in mod, false)
})

test('the split files import each other without a cycle', () => {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.ts'))
  assert.ok(files.length >= 8, 'tools/ holds the split files')
  const graph = new Map<string, string[]>()
  for (const f of files) {
    const src = fs.readFileSync(path.join(DIR, f), 'utf8')
    graph.set(f, [...src.matchAll(/(?:from|import) '\.\/([A-Za-z]+)\.ts'/g)].map((m) => `${m[1]}.ts`))
  }
  const state = new Map<string, 1 | 2>()
  const visit = (f: string, trail: string[]) => {
    if (state.get(f) === 2) return
    assert.notEqual(state.get(f), 1, `import cycle: ${[...trail, f].join(' -> ')}`)
    state.set(f, 1)
    for (const g of graph.get(f) ?? []) visit(g, [...trail, f])
    state.set(f, 2)
  }
  for (const f of files) visit(f, [])
})

test('no split file imports the barrel back, and nothing outside tools/ reaches into it', () => {
  for (const f of fs.readdirSync(DIR)) assert.doesNotMatch(fs.readFileSync(path.join(DIR, f), 'utf8'), /from '\.\.\/tools\.ts'/, f)
  const SERVER = path.join(HERE, '..', '..')
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]))
  const offenders = walk(SERVER).filter((f) => /\.(ts|js)$/.test(f) && !f.startsWith(DIR + path.sep) && /chat\/tools\/|from '\.\/tools\/[^']+'/.test(fs.readFileSync(f, 'utf8')) && !f.endsWith('toolsBarrel.test.ts') && f !== path.join(HERE, 'tools.ts'))
  assert.deepEqual(offenders, [])
})
