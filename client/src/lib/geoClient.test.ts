// The client side of the geometry channel (charts C5): the manifest, the key index and the geometry file, fetched on demand and memoized.
//
//   node --test client/src/lib/geoClient.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { geoUrl, loadGeoIndex, resolveMap, resetGeoCache } from './geoClient.ts'
import type { ChartSpec } from '../../../shared/chartSpec.ts'

const DATA = path.join(import.meta.dirname, '../../../shared/geo/data')
function fetcher(log: string[]) {
  return async (name: string): Promise<unknown> => {
    log.push(name)
    const p = path.join(DATA, name)
    if (!/^[A-Za-z0-9._-]+$/.test(name) || !fs.existsSync(p)) throw new Error(`HTTP 404 ${name}`)
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  }
}
const choro = (geo: Array<[string, number]>) => ({ v: 2, type: 'choropleth', data: { geo }, format: { title: 'M' } }) as ChartSpec

test('geoUrl keeps the name a single path segment', () => {
  assert.equal(geoUrl('manifest.json'), '/api/geo/manifest.json')
  assert.equal(geoUrl('../x'), '/api/geo/..%2Fx')
})

test('the index loads the manifest and the two small key files, and not the municipalities until asked', async () => {
  resetGeoCache()
  const log: string[] = []
  const idx = await loadGeoIndex(fetcher(log), { muns: false })
  assert.equal(idx.ufs.length, 27)
  assert.equal(idx.muns.length, 0)
  assert.ok(!log.some((n) => n.startsWith('keys.br-mun')))
  assert.match(idx.files['br-uf'], /^br-uf\./)
})

test('a UF choropleth fetches its one geometry file; a second map reuses everything', async () => {
  resetGeoCache()
  const log: string[] = []
  const f = fetcher(log)
  const r = await resolveMap(choro([['SP', 1], ['RJ', 2], ['MG', 3]]), f)
  assert.equal(r!.plan.layer, 'br-uf')
  assert.equal(r!.file.features.length, 27)
  const n = log.length
  await resolveMap(choro([['SP', 1], ['BA', 2], ['MG', 3]]), f)
  assert.equal(log.length, n, 'manifest, keys and geometry are memoized')
})

test('municipalities load their keys only when the UF and world layers do not match', async () => {
  resetGeoCache()
  const log: string[] = []
  const r = await resolveMap(choro([['3550308', 1], ['3304557', 2], ['3106200', 3]]), fetcher(log))
  assert.equal(r!.plan.layer, 'br-mun')
  assert.ok(log.some((n) => n.startsWith('keys.br-mun')))
})

test('a spec that matches no layer is null, and a failed fetch rejects and is retried (not cached as failed)', async () => {
  resetGeoCache()
  assert.equal(await resolveMap(choro([['Foo', 1], ['Bar', 2]]), fetcher([])), null)
  resetGeoCache()
  let fail = true
  const flaky = async (name: string) => {
    if (fail) throw new Error('network')
    return fetcher([])(name)
  }
  await assert.rejects(resolveMap(choro([['SP', 1], ['RJ', 2]]), flaky))
  fail = false
  assert.ok(await resolveMap(choro([['SP', 1], ['RJ', 2]]), flaky))
})
