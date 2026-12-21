// RS-12: `blocks.ts` is a public barrel over `blocks/*.ts`. This pins the three things the split must keep:
// the barrel's export names (no importer changes), the module layout, and an import graph without cycles.
//
//   node --test server/domains/chat/blocks.barrel.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..', '..')
const DIR = path.join(HERE, 'blocks')

// Captured from the pre-split `blocks.ts` (origin/dev 6570279a); sorted, as Object.keys(await import(...)).sort().
const EXPORT_NAMES = [
  'MAX_BLOCKS', 'MAX_TWEAK_IMAGES', 'MAX_UNCERTAINTY_ITEMS', 'SYSTEM_SKILLS', 'activeSystemSkills', 'buildBlocksInstruction',
  'buildNewCandidatesHint', 'clientWorkingSlides', 'detectCapabilities', 'evidenceDates', 'extractDeckOutline', 'extractPrismBlocks',
  'groundingDirective', 'hasDataIntent', 'hasRichDesignSystem', 'hasScheduleSignal', 'numberUncertaintySources', 'parseInlineImages',
  'sanitizeDeckOutline', 'sanitizeDocument', 'sanitizeHtmlDeck', 'sanitizeQuestionAnswers', 'sanitizeSpreadsheet', 'sanitizeUncertainty',
  'shouldClassifyIntent', 'spliceAttachedImages', 'stripBlockPlaceholders', 'usableIconAssets', 'usableImageAssets', 'wantsLiveData',
  'wantsSchedule', 'webFallbackDirective',
]

const LAYOUT = ['capabilities', 'chartPolicy', 'deckBlocks', 'extract', 'instructions', 'sanitizers', 'templateHints']

const walk = (d: string): string[] =>
  fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]))

test('the barrel exports exactly the names it exported before the split', async () => {
  const m = await import('./blocks.ts')
  assert.deepEqual(Object.keys(m).sort(), EXPORT_NAMES)
})

test('the bodies live in blocks/ and blocks.ts holds no logic', () => {
  for (const f of LAYOUT) assert.ok(fs.existsSync(path.join(DIR, `${f}.ts`)), `blocks/${f}.ts`)
  const barrel = fs.readFileSync(path.join(HERE, 'blocks.ts'), 'utf8')
  const code = barrel.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'))
  assert.ok(code.length > 0 && code.every((l) => /^export (type )?\{[^}]*\} from '\.\/blocks\/\w+\.ts'$/.test(l)), 'barrel is re-exports only')
})

test('nothing outside blocks/ reaches into blocks/<file> (the barrel is the only door)', () => {
  const offenders = walk(SERVER)
    .filter((f) => /\.(ts|js|mjs)$/.test(f) && !f.startsWith(DIR + path.sep) && f !== fileURLToPath(import.meta.url))
    .filter((f) => /from\s+['"][^'"]*chat\/blocks\/\w+(\.ts)?['"]|from\s+['"]\.\/blocks\/\w+(\.ts)?['"]/.test(fs.readFileSync(f, 'utf8')))
    .filter((f) => path.basename(f) !== 'blocks.ts')
  assert.deepEqual(offenders, [])
})

test('the import graph of blocks/*.ts has no cycles', () => {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.ts'))
  const edges = new Map<string, string[]>(
    files.map((f) => [
      f,
      [...fs.readFileSync(path.join(DIR, f), 'utf8').matchAll(/^(?:import|export)\b[^'\n]*from\s+'\.\/(\w+)\.ts'/gm)].map((m) => `${m[1]}.ts`),
    ]),
  )
  const state = new Map<string, 1 | 2>()
  const visit = (f: string, trail: string[]) => {
    if (state.get(f) === 2) return
    assert.notEqual(state.get(f), 1, `import cycle: ${[...trail, f].join(' -> ')}`)
    state.set(f, 1)
    for (const t of edges.get(f) || []) visit(t, [...trail, f])
    state.set(f, 2)
  }
  for (const f of files) visit(f, [])
})
