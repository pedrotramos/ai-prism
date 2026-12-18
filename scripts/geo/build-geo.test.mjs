// The geometry pipeline (charts C3): determinism, the output contract and the guards, on small hand-made sources.
//
//   node --test scripts/geo/build-geo.test.mjs
// The real sources are downloaded by `node scripts/geo/build-geo.mjs --download <dir>`; the full-data
// determinism run is manual (GEO_SRC_DIR=<dir> node --test scripts/geo/build-geo.test.mjs adds it).
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildGeo } from './build-geo.mjs'

const poly = (...rings) => ({ type: 'Polygon', coordinates: rings })
const rect = (x0, y0, x1, y1) => [[x0, y0], [x0, y1], [x1, y1], [x1, y0], [x0, y0]] // clockwise
const feat = (properties, geometry) => ({ type: 'Feature', properties, geometry })
const fc = (features) => JSON.stringify({ type: 'FeatureCollection', features })

function writeSources(dir) {
  const ne = (iso, a3, eh, pt, en, es, geometry, a2 = 'XX') =>
    feat({ ISO_A3: iso, ADM0_A3: a3, ISO_A3_EH: eh, ISO_A2: a2, NAME_PT: pt, NAME_EN: en, NAME_ES: es }, geometry)
  fs.writeFileSync(
    path.join(dir, 'ne.geojson'),
    fc([
      ne('BRA', 'BRA', 'BRA', 'Brasil', 'Brazil', 'Brasil', poly(rect(-60, -5, -50, -15), [[-56, -8], [-56, -10], [-54, -10], [-54, -8], [-56, -8]].reverse()), 'BR'),
      ne('-99', 'FRA', 'FRA', 'França', 'France', 'Francia', poly(rect(2, 45, 5, 48)), 'FR'),
      ne('FJI', 'FJI', 'FJI', 'Fiji', 'Fiji', 'Fiyi', { type: 'MultiPolygon', coordinates: [[rect(177, -17, 180, -19)], [rect(-180, -16, -178, -18)]] }, 'FJ'),
      ne('TNY', 'TNY', 'TNY', 'Minúsculo', 'Tiny', 'Diminuto', poly(rect(10, 10, 10.01, 10.01)), 'TY'),
    ]),
  )
  fs.writeFileSync(path.join(dir, 'uf.json'), fc([feat({ codarea: '35' }, poly(rect(-53, -20, -44, -25))), feat({ codarea: '33' }, poly(rect(-44, -21, -41, -23.5)))]))
  fs.writeFileSync(
    path.join(dir, 'mun-35.json'),
    fc([
      feat({ codarea: '3550308' }, poly(rect(-53, -20, -48, -25))),
      feat({ codarea: '3509502' }, poly(rect(-48, -20, -44, -22.5))),
      feat({ codarea: '3500105' }, poly(rect(-48, -22.5, -44, -25))),
    ]),
  )
  fs.writeFileSync(
    path.join(dir, 'mun-33.json'),
    fc([feat({ codarea: '3304557' }, poly(rect(-44, -21, -42.5, -23.5))), feat({ codarea: '3303500' }, poly(rect(-42.5, -21, -41, -23.5)))]),
  )
  fs.writeFileSync(
    path.join(dir, 'estados.json'),
    JSON.stringify([
      { id: 35, sigla: 'SP', nome: 'São Paulo' },
      { id: 33, sigla: 'RJ', nome: 'Rio de Janeiro' },
    ]),
  )
  const m = (id, nome) => ({ id, nome })
  fs.writeFileSync(
    path.join(dir, 'municipios.json'),
    JSON.stringify([m(3550308, 'São Paulo'), m(3509502, 'Campinas'), m(3500105, 'Adamantina'), m(3304557, 'Rio de Janeiro'), m(3303500, 'Nova Iguaçu')]),
  )
}

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `geo-${p}-`))
const FIXTURE = { expect: null }
const listing = (dir) => Object.fromEntries(fs.readdirSync(dir).sort().map((n) => [n, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, n))).digest('hex')]))
const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))

async function buildTwice() {
  const src = tmp('src')
  writeSources(src)
  const a = tmp('a')
  const b = tmp('b')
  await buildGeo({ srcDir: src, outDir: a, ...FIXTURE })
  await buildGeo({ srcDir: src, outDir: b, ...FIXTURE })
  return { src, a, b }
}

test('re-running the script is byte-identical (names, bytes, manifest)', async () => {
  const { a, b } = await buildTwice()
  assert.deepEqual(listing(a), listing(b))
  assert.ok(Object.keys(listing(a)).includes('manifest.json'))
})

test('the manifest lists every output with a hash that matches name and content, and carries no timestamp', async () => {
  const { a } = await buildTwice()
  const manifest = readJson(a, 'manifest.json')
  const names = fs.readdirSync(a).filter((n) => n !== 'manifest.json').sort()
  assert.deepEqual(manifest.files.map((f) => f.name).sort(), names)
  for (const f of manifest.files) {
    const buf = fs.readFileSync(path.join(a, f.name))
    const sha = crypto.createHash('sha256').update(buf).digest('hex')
    assert.equal(f.sha256, sha)
    assert.equal(f.bytes, buf.length)
    assert.ok(f.name.endsWith(`.${sha.slice(0, 10)}.json`), f.name)
  }
  assert.ok(!/20\d\d-\d\d-\d\d/.test(JSON.stringify(manifest)), 'no date in the manifest (determinism)')
  assert.deepEqual(manifest.files.map((f) => f.name), [...manifest.files.map((f) => f.name)].sort())
})

test('layers and scopes: world, br-uf, br-mun (all) and one br-mun file per UF', async () => {
  const { a } = await buildTwice()
  const m = readJson(a, 'manifest.json').files
  const pick = (layer, scope) => m.find((f) => f.layer === layer && f.scope === scope && !f.name.startsWith('keys.'))
  assert.ok(pick('world', undefined))
  assert.ok(pick('br-uf', undefined))
  assert.ok(pick('br-mun', undefined))
  assert.ok(pick('br-mun', 'BR-SP'))
  assert.ok(pick('br-mun', 'BR-RJ'))
  assert.equal(readJson(a, pick('br-mun', 'BR-SP').name).features.length, 3)
  assert.equal(readJson(a, pick('br-mun', undefined).name).features.length, 5)
  assert.equal(readJson(a, pick('br-uf', undefined).name).features.length, 2)
})

test('keys: ISO_A3 with the ADM0/EH fallback for -99, BR-<sigla> for UFs, the 7-digit code for municipalities', async () => {
  const { a } = await buildTwice()
  const m = readJson(a, 'manifest.json').files
  const world = readJson(a, m.find((f) => f.layer === 'world' && !f.name.startsWith('keys.')).name)
  assert.deepEqual(world.features.map((f) => f.k).sort(), ['BRA', 'FJI', 'FRA', 'TNY'])
  const uf = readJson(a, m.find((f) => f.layer === 'br-uf' && !f.name.startsWith('keys.')).name)
  assert.deepEqual(uf.features.map((f) => f.k).sort(), ['BR-RJ', 'BR-SP'])
  assert.equal(uf.features.find((f) => f.k === 'BR-SP').n, 'São Paulo')
  const mun = readJson(a, m.find((f) => f.layer === 'br-mun' && !f.scope && !f.name.startsWith('keys.')).name)
  assert.equal(mun.features.find((f) => f.k === '3509502').n, 'Campinas')
  const wk = readJson(a, m.find((f) => f.layer === 'world' && f.name.startsWith('keys.')).name)
  const fr = wk.find((e) => e.k === 'FRA')
  assert.deepEqual(fr.n, { pt: 'França', en: 'France', es: 'Francia' })
  assert.ok(fr.f.includes('franca') && fr.f.includes('francia'))
  const mk = readJson(a, m.find((f) => f.layer === 'br-mun' && f.name.startsWith('keys.')).name)
  assert.deepEqual(mk.find((e) => e.k === '3304557'), { k: '3304557', name: 'Rio de Janeiro', uf: 'RJ', f: 'rio de janeiro' })
})

test('paths: absolute M/L/Z at 0.1 px, inside the viewBox, never empty (a tiny region keeps a mark), antimeridian split', async () => {
  const { a } = await buildTwice()
  const m = readJson(a, 'manifest.json').files
  const world = readJson(a, m.find((f) => f.layer === 'world' && !f.name.startsWith('keys.')).name)
  assert.equal(world.projection.type, 'equalEarth')
  assert.equal(world.viewBox[0], 1000)
  for (const ft of world.features) {
    assert.match(ft.d, /^(?:[ML]-?\d+(?:\.\d)? -?\d+(?:\.\d)?|Z)+$/, ft.k)
    assert.ok((ft.d.match(/M/g) || []).length >= 1)
    for (const [x, y] of [...ft.d.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((r) => [Number(r[1]), Number(r[2])])) {
      assert.ok(x >= -1 && x <= 1001 && y >= -1 && y <= world.viewBox[1] + 1, `${ft.k} ${x},${y}`)
    }
  }
  const fji = world.features.find((f) => f.k === 'FJI')
  assert.ok((fji.d.match(/M/g) || []).length >= 2, 'Fiji stays two shapes, not one stretched across the map')
  const bra = world.features.find((f) => f.k === 'BRA')
  assert.ok((bra.d.match(/M/g) || []).length >= 2, 'the hole is a second ring')
  const uf = readJson(a, m.find((f) => f.layer === 'br-uf' && !f.name.startsWith('keys.')).name)
  assert.equal(uf.projection.type, 'conicEqualArea')
  assert.deepEqual(uf.projection.parallels, [-2, -22])
})

test('anchors sit inside the viewBox and projection params are stored so points can be projected at runtime', async () => {
  const { a } = await buildTwice()
  const m = readJson(a, 'manifest.json').files
  for (const f of m.filter((x) => !x.name.startsWith('keys.'))) {
    const file = readJson(a, f.name)
    assert.equal(typeof file.projection.scale, 'number')
    assert.equal(file.projection.translate.length, 2)
    for (const ft of file.features) {
      assert.ok(ft.c[0] >= 0 && ft.c[0] <= 1000 && ft.c[1] >= 0 && ft.c[1] <= file.viewBox[1], `${f.name} ${ft.k} ${ft.c}`)
    }
  }
})

test('stale hashed outputs are removed; files the script does not own (NOTICE) are kept', async () => {
  const src = tmp('src')
  writeSources(src)
  const out = tmp('out')
  fs.writeFileSync(path.join(out, 'world.0000000000.json'), '{}')
  fs.writeFileSync(path.join(out, 'NOTICE'), 'kept')
  await buildGeo({ srcDir: src, outDir: out, ...FIXTURE })
  assert.ok(!fs.existsSync(path.join(out, 'world.0000000000.json')))
  assert.equal(fs.readFileSync(path.join(out, 'NOTICE'), 'utf8'), 'kept')
})

test('the real count guard refuses a source that is not 27 UFs / 5,570 municipalities', async () => {
  const src = tmp('src')
  writeSources(src)
  await assert.rejects(() => buildGeo({ srcDir: src, outDir: tmp('x') }), /expected \d+(-\d+)? (countries|UFs|municipalities)/)
})

test('a municipality code the names list does not know is an error, not a silent blank name', async () => {
  const src = tmp('src')
  writeSources(src)
  const mun = JSON.parse(fs.readFileSync(path.join(src, 'municipios.json'), 'utf8')).filter((e) => e.id !== 3500105)
  fs.writeFileSync(path.join(src, 'municipios.json'), JSON.stringify(mun))
  await assert.rejects(() => buildGeo({ srcDir: src, outDir: tmp('x'), ...FIXTURE }), /3500105/)
})

test('the script writes only inside outDir', async () => {
  const src = tmp('src')
  writeSources(src)
  const before = fs.readdirSync(src).sort()
  await buildGeo({ srcDir: src, outDir: tmp('x'), ...FIXTURE })
  assert.deepEqual(fs.readdirSync(src).sort(), before)
})

test('full data re-run is byte-identical to the committed files (a no-op unless GEO_SRC_DIR is set; CI fails on skips)', async () => {
  if (!process.env.GEO_SRC_DIR) return
  const out = tmp('full')
  await buildGeo({ srcDir: process.env.GEO_SRC_DIR, outDir: out })
  const committed = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'shared', 'geo', 'data')
  const own = (d) => Object.fromEntries(Object.entries(listing(d)).filter(([n]) => n !== 'NOTICE'))
  assert.deepEqual(own(out), own(committed))
})
