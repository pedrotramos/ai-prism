// CH8: the rasterizer resolves under `npm start` from server-dist: the wasm is copied next to the bundle by the build, the fonts are the committed
// shared/chart/fonts next to server-dist, and nothing is read from node_modules (the deploy ships none).
//   node --test tests/chartRasterDist.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { RASTER_ASSETS_BUILD } from '../scripts/build-appkit.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('the build copies the resvg wasm next to the bundle (server-dist/resvg_bg.wasm)', () => {
  assert.equal(RASTER_ASSETS_BUILD.wasmName, 'resvg_bg.wasm')
  assert.ok(existsSync(RASTER_ASSETS_BUILD.wasmSource), 'the source wasm is installed')
})

test('a bundled chartRaster draws a PNG from a deploy-shaped folder with no node_modules (the way npm start runs it)', async () => {
  const work = mkdtempSync(path.join(tmpdir(), 'ch8-dist-'))
  try {
    const dist = path.join(work, 'server-dist')
    mkdirSync(dist, { recursive: true })
    const entry = path.join(work, 'entry.ts')
    writeFileSync(entry, `import { rasterizeChart } from ${JSON.stringify(path.join(ROOT, 'server/chartRaster.ts'))}
import { FIXTURES } from ${JSON.stringify(path.join(ROOT, 'shared/chart/testFixtures.ts'))}
import { DEFAULT_CHART_THEME } from ${JSON.stringify(path.join(ROOT, 'shared/chart/theme.ts'))}
const r = await rasterizeChart(FIXTURES.sankey, { theme: DEFAULT_CHART_THEME, locale: 'pt', width: 480, height: 300 })
console.log(JSON.stringify({ ok: !!r, magic: r ? r.png.subarray(1, 4).toString('latin1') : null, bytes: r ? r.png.length : 0 }))
`)
    await build({
      entryPoints: { chartraster: entry },
      outdir: dist,
      outExtension: { '.js': '.mjs' },
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      logLevel: 'error',
      banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
      absWorkingDir: ROOT,
    })
    {
      cpSync(RASTER_ASSETS_BUILD.wasmSource, path.join(dist, RASTER_ASSETS_BUILD.wasmName))
      cpSync(path.join(ROOT, 'shared', 'chart', 'fonts'), path.join(work, 'shared', 'chart', 'fonts'), { recursive: true })
      const r = spawnSync(process.execPath, [path.join(dist, 'chartraster.mjs')], { cwd: work, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, NODE_PATH: '' } })
      assert.equal(r.status, 0, r.stderr)
      const out = JSON.parse(r.stdout.trim().split('\n').pop())
      assert.deepEqual({ ok: out.ok, magic: out.magic }, { ok: true, magic: 'PNG' })
      assert.ok(out.bytes > 2000)
      assert.ok(!existsSync(path.join(work, 'node_modules')))
      assert.ok(readFileSync(path.join(dist, 'chartraster.mjs'), 'utf8').length > 1000)
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('a bundled renderXlsx from a deploy-shaped folder writes the picture into the .xlsx (the real export path, no node_modules)', async () => {
  const work = mkdtempSync(path.join(tmpdir(), 'ch8-xlsx-'))
  try {
    const dist = path.join(work, 'server-dist')
    mkdirSync(dist, { recursive: true })
    const entry = path.join(work, 'entry.ts')
    writeFileSync(entry, `import { renderXlsx } from ${JSON.stringify(path.join(ROOT, 'server/xlsx-export.ts'))}
import { sanitizeSpreadsheet } from ${JSON.stringify(path.join(ROOT, 'server/domains/chat/blocks.ts'))}
import JSZip from 'jszip'
const book = { title: 'T', sheets: [{ name: 'Vendas', blocks: [{ kind: 'title', text: 'Vendas' }, { kind: 'table', columns: [{ header: 'Região' }, { header: 'Receita' }], rows: [['Sul', 10], ['Norte', 40], ['Leste', 25]] }], charts: [{ kind: 'funnel', tableBlock: 1, categoryColumn: 0, valueColumns: [1], title: 'Funil' }] }] }
const buf = await renderXlsx(sanitizeSpreadsheet(book)!)
const zip = await JSZip.loadAsync(buf)
console.log(JSON.stringify({ media: Object.keys(zip.files).filter((f) => /^xl\\/media\\/.+\\.png$/.test(f)).length }))
`)
    await build({
      entryPoints: { xlsx: entry }, nodePaths: [path.join(ROOT, 'node_modules')], outdir: dist, outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'error', absWorkingDir: ROOT,
      banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
    })
    cpSync(RASTER_ASSETS_BUILD.wasmSource, path.join(dist, RASTER_ASSETS_BUILD.wasmName))
    cpSync(path.join(ROOT, 'shared', 'chart', 'fonts'), path.join(work, 'shared', 'chart', 'fonts'), { recursive: true })
    const r = spawnSync(process.execPath, [path.join(dist, 'xlsx.mjs')], { cwd: work, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH } })
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()), { media: 1 })
    // and without the wasm next to the bundle the same export still works: the table plus the note, no picture (fail-soft)
    rmSync(path.join(dist, RASTER_ASSETS_BUILD.wasmName))
    const r2 = spawnSync(process.execPath, [path.join(dist, 'xlsx.mjs')], { cwd: work, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH } })
    assert.equal(r2.status, 0, r2.stderr)
    assert.deepEqual(JSON.parse(r2.stdout.trim().split('\n').pop()), { media: 0 })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
