// The committed geometry (charts C3, design §1.3 and §5.2): manifest integrity, size budgets, path grammar, counts, notice.
//
//   node --test shared/geo/geoData.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data')
const KB = 1000
const read = (n: string) => fs.readFileSync(path.join(DATA, n))
const manifest = JSON.parse(read('manifest.json').toString('utf8'))
type Entry = { name: string; layer: string; scope?: string; bytes: number; sha256: string; features: number }
const files: Entry[] = manifest.files
const geo = files.filter((f) => !f.name.startsWith('keys.'))
const byLayer = (layer: string) => geo.filter((f) => f.layer === layer)
const one = (layer: string): Entry => {
  const [f] = byLayer(layer)
  assert.ok(f, `a ${layer} file`)
  return f
}

test('manifest lists every data file, and each hash matches its name and its content', () => {
  const onDisk = fs.readdirSync(DATA).filter((n) => n.endsWith('.json') && n !== 'manifest.json').sort()
  assert.deepEqual(files.map((f) => f.name).sort(), onDisk)
  for (const f of files) {
    const buf = read(f.name)
    const sha = crypto.createHash('sha256').update(buf).digest('hex')
    assert.equal(sha, f.sha256, f.name)
    assert.equal(buf.length, f.bytes, f.name)
    assert.ok(f.name.includes(`.${sha.slice(0, 10)}.json`), `${f.name} carries the content hash`)
  }
})

test('feature counts: Natural Earth 110m countries, 27 UFs, 5,570 municipalities', () => {
  const world = JSON.parse(read(one('world').name).toString())
  assert.ok(world.features.length >= 170 && world.features.length <= 180, `world ${world.features.length}`)
  assert.equal(new Set(world.features.map((f: { k: string }) => f.k)).size, world.features.length, 'world keys unique')
  const uf = JSON.parse(read(one('br-uf').name).toString())
  assert.equal(uf.features.length, 27)
  assert.ok(uf.features.some((f: { k: string }) => f.k === 'BR-SP'))
  const allMun = byLayer('br-mun').filter((f) => !f.scope)
  assert.equal(allMun.length, 1)
  const mun = JSON.parse(read(allMun[0]!.name).toString())
  assert.equal(mun.features.length, 5570)
  assert.equal(new Set(mun.features.map((f: { k: string }) => f.k)).size, 5570, 'municipality keys unique')
  assert.ok(mun.features.every((f: { k: string }) => /^\d{7}$/.test(f.k)))
  const scoped = byLayer('br-mun').filter((f) => f.scope)
  assert.equal(scoped.length, 27)
  assert.equal(scoped.reduce((n, f) => n + f.features, 0), 5570)
})

test('size budgets (§1.3): world <= 250 KB, UF <= 150 KB, municipalities per UF <= 450 KB, all municipalities <= 3.5 MB', () => {
  assert.ok(one('world').bytes <= 250 * KB, `world ${one('world').bytes}`)
  assert.ok(one('br-uf').bytes <= 150 * KB, `br-uf ${one('br-uf').bytes}`)
  for (const f of byLayer('br-mun')) {
    if (f.scope) assert.ok(f.bytes <= 450 * KB, `${f.name} ${f.bytes}`)
    else assert.ok(f.bytes <= 3500 * KB, `${f.name} ${f.bytes}`)
  }
})

test('every path is absolute M/L/Z with at most one decimal; features carry key, name, path and anchor', () => {
  const grammar = /^(?:[ML]-?\d+(?:\.\d)? -?\d+(?:\.\d)?|Z)+$/
  for (const f of geo) {
    const file = JSON.parse(read(f.name).toString())
    assert.equal(file.v, 1)
    assert.equal(file.layer, f.layer)
    assert.equal(file.viewBox[0], 1000)
    assert.ok(file.viewBox[1] > 100 && file.viewBox[1] < 2000)
    assert.ok(['equalEarth', 'conicEqualArea'].includes(file.projection.type))
    for (const ft of file.features) {
      assert.equal(typeof ft.k, 'string')
      assert.equal(typeof ft.n, 'string')
      assert.ok(ft.d.length > 0 && !/[^MLZ0-9.,\- ]/.test(ft.d), `${f.name} ${ft.k} path alphabet`)
      assert.ok(grammar.test(ft.d), `${f.name} ${ft.k} path grammar`)
      assert.ok(ft.d.startsWith('M') && ft.d.endsWith('Z'))
      assert.equal(ft.c.length, 2)
    }
  }
})

test('keys files carry the server-side index for every layer', () => {
  const k = files.filter((f) => f.name.startsWith('keys.'))
  assert.deepEqual(k.map((f) => f.layer).sort(), ['br-mun', 'br-uf', 'world'])
  const uf = JSON.parse(read(k.find((f) => f.layer === 'br-uf')!.name).toString())
  const sp = uf.find((e: { k: string }) => e.k === 'BR-SP')
  assert.equal(sp.uf, 'SP')
  assert.equal(sp.code, 35)
  assert.equal(sp.n, 'São Paulo')
  const mun = JSON.parse(read(k.find((f) => f.layer === 'br-mun')!.name).toString())
  assert.equal(mun.length, 5570)
  assert.deepEqual(mun.find((e: { k: string }) => e.k === '3550308').uf, 'SP')
  const world = JSON.parse(read(k.find((f) => f.layer === 'world')!.name).toString())
  const br = world.find((e: { k: string }) => e.k === 'BRA')
  assert.equal(br.a2, 'BR')
  assert.equal(br.n.pt, 'Brasil')
  assert.equal(br.n.en, 'Brazil')
})

test('NOTICE records Natural Earth and IBGE licence and attribution, and the de facto border statement', () => {
  const t = fs.readFileSync(path.join(DATA, 'NOTICE'), 'utf8')
  assert.match(t, /Natural Earth/)
  assert.match(t, /public domain/i)
  assert.match(t, /de facto/i)
  assert.match(t, /Fonte: IBGE/)
  assert.match(t, /CC BY 4\.0|Creative Commons/)
  assert.match(t, /biblioteca\.ibge\.gov\.br/)
})
