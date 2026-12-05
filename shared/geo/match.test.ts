// matchGeo (charts C4, design-charts §5.2 and §7): which map layer a column of labels reads as, and each label's key.
//
//   node --test shared/geo/match.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { matchGeo, matchGeoRows } from './match.ts'
import { loadGeoKeyIndex } from '../../server/geoKeys.ts'
import type { MunKey } from './types.ts'

const index = loadGeoKeyIndex()!
const UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO']
const munsOf = (uf: string): MunKey[] => index.muns.filter((m) => m.uf === uf)

test('the key index loads from the committed data', () => {
  assert.ok(index)
  assert.equal(index.ufs.length, 27)
  assert.equal(index.muns.length, 5570)
  assert.ok(index.world.length >= 170)
})

test('27 UF siglas: layer br-uf, every key resolved, the manifest file named', () => {
  const m = matchGeo(index, UFS)!
  assert.equal(m.layer, 'br-uf')
  assert.equal(m.matched, 27)
  assert.equal(m.total, 27)
  assert.deepEqual(m.keys, UFS.map((u) => `BR-${u}`))
  assert.match(m.file, /^br-uf\.[0-9a-f]{10}\.json$/)
  assert.equal(m.scope, undefined)
})

test('UFs by name with accents dropped, by BR-SP and by IBGE code, case-insensitive (each spelling on its own region)', () => {
  const m = matchGeo(index, ['São Paulo', 'ceara', 'PARANÁ', 'BR-RJ', '31', 53, 'bahia'] as unknown as string[])!
  assert.equal(m.layer, 'br-uf')
  assert.deepEqual(m.keys, ['BR-SP', 'BR-CE', 'BR-PR', 'BR-RJ', 'BR-MG', 'BR-DF', 'BR-BA'])
  assert.deepEqual(matchGeo(index, ['35', 'RJ', 'MG', 'BA', 'CE'])!.keys, ['BR-SP', 'BR-RJ', 'BR-MG', 'BR-BA', 'BR-CE'], 'IBGE code')
})

test('countries in pt, en and es plus ISO2 and ISO3 (each spelling on its own country)', () => {
  const m = matchGeo(index, ['Brasil', 'Germany', 'Argentina', 'US', 'FRA', 'Japão', 'Chile', 'España'])!
  assert.equal(m.layer, 'world')
  assert.equal(m.matched, 8)
  assert.deepEqual(m.keys.slice(0, 5), ['BRA', 'DEU', 'ARG', 'USA', 'FRA'])
  assert.match(m.file, /^world\./)
  assert.deepEqual(matchGeo(index, ['Alemania', 'Francia', 'Brasil', 'Chile', 'Perú'])!.keys, ['DEU', 'FRA', 'BRA', 'CHL', 'PER'], 'es')
  assert.deepEqual(matchGeo(index, ['Estados Unidos', 'Francia', 'Brasil', 'Chile', 'Perú'])!.keys, ['USA', 'FRA', 'BRA', 'CHL', 'PER'], 'pt/es')
})

test('municipalities by 7-digit IBGE code; scope BR-SP and the per-UF file when all are in one UF', () => {
  const sp = munsOf('SP').slice(0, 30)
  const m = matchGeo(index, sp.map((x) => x.k))!
  assert.equal(m.layer, 'br-mun')
  assert.equal(m.scope, 'BR-SP')
  assert.match(m.file, /^br-mun-SP\.[0-9a-f]{10}\.json$/)
  assert.deepEqual(m.keys, sp.map((x) => x.k))
})

test('municipalities spread over several UFs use the whole-country file, no scope', () => {
  const mix = [...munsOf('SP').slice(0, 5), ...munsOf('MG').slice(0, 5)]
  const m = matchGeo(index, mix.map((x) => x.k))!
  assert.equal(m.layer, 'br-mun')
  assert.equal(m.scope, undefined)
  assert.match(m.file, /^br-mun\.[0-9a-f]{10}\.json$/)
})

test('municipality by "Nome - UF", "Nome/UF" and "Nome (UF)"', () => {
  const m = matchGeo(index, ['Campinas - SP', 'Santos/SP', 'Belém (PA)', 'Belém - PB', 'Niterói/RJ'])!
  assert.equal(m.layer, 'br-mun')
  assert.equal(m.matched, 5)
  assert.deepEqual(m.keys, ['3509502', '3548500', '1501402', '2501906', '3303302'])
})

test('a bare name shared by several municipalities stays unresolved, a unique one resolves', () => {
  const codes = munsOf('SP').slice(0, 9).map((x) => x.k)
  const m = matchGeo(index, [...codes, 'Bom Jesus'])!
  assert.equal(m.matched, 9)
  assert.equal(m.total, 10)
  assert.equal(m.keys[9], null)
  const u = matchGeo(index, [...codes, 'Campinas'])!
  assert.equal(u.keys[9], '3509502')
})

test('a column of UF names reads as UFs, not as the municipalities of the same name', () => {
  const m = matchGeo(index, ['São Paulo', 'Rio de Janeiro', 'Minas Gerais', 'Bahia'])!
  assert.equal(m.layer, 'br-uf')
})

test('under 80% matched is null; exactly 80% passes', () => {
  assert.equal(matchGeo(index, ['SP', 'RJ', 'MG', 'Narnia', 'Mordor']), null)
  const m = matchGeo(index, ['SP', 'RJ', 'MG', 'BA', 'Narnia'])!
  assert.equal(m.matched, 4)
  assert.equal(m.total, 5)
  assert.equal(m.keys[4], null)
})

test('labels that are not geography are null; an empty list is null', () => {
  assert.equal(matchGeo(index, ['Palmeiras', 'Flamengo', 'Botafogo']), null)
  assert.equal(matchGeo(index, []), null)
})

test('the column name only breaks ties', () => {
  const tie = matchGeo(index, ['AL', 'BA'], { column: 'country' })!
  assert.equal(tie.layer, 'world')
  assert.equal(matchGeo(index, ['AL', 'BA'], { column: 'estado' })!.layer, 'br-uf')
})

test('matchGeoRows is the validator context: choropleth counts matched labels, pointmap rows are all located', () => {
  assert.deepEqual(matchGeoRows(index, 'choropleth', [['SP', 1], ['RJ', 2], ['XX', 3]]), { matched: 2, total: 3 })
  assert.deepEqual(matchGeoRows(index, 'choropleth', [['Foo', 1]]), { matched: 0, total: 1 })
  assert.deepEqual(matchGeoRows(index, 'pointmap', [[-23.5, -46.6, 10, 'SP'], [-22.9, -43.2, 5]]), { matched: 2, total: 2 })
})

test('two distinct labels resolving to one region: the first keeps the key, the later is unmatched and counted, never merged', () => {
  const m = matchGeo(index, ['SP', 'RJ', 'MG', 'BA', 'CE', 'São Paulo'])!
  assert.deepEqual(m.keys, ['BR-SP', 'BR-RJ', 'BR-MG', 'BR-BA', 'BR-CE', null])
  assert.equal(m.matched, 5)
  assert.equal(m.collisions, 1)
  assert.equal(m.total, 6)
})

test('the same label twice is a repeat, not a collision: both keep the key', () => {
  const m = matchGeo(index, ['SP', 'SP', 'RJ'])!
  assert.deepEqual(m.keys, ['BR-SP', 'BR-SP', 'BR-RJ'])
  assert.equal(m.collisions ?? 0, 0)
})

test('collisions count against the 80%: 4 regions + 1 alias of the first is 80%, two aliases is under', () => {
  assert.ok(matchGeo(index, ['SP', 'RJ', 'MG', 'BA', 'São Paulo']))
  assert.equal(matchGeo(index, ['SP', 'RJ', 'MG', 'São Paulo', 'sao paulo']), null)
})

test('matchGeoRows (the validator context) does not count an alias as a matched region', () => {
  assert.deepEqual(matchGeoRows(index, 'choropleth', [['SP', 1], ['RJ', 2], ['MG', 3], ['BA', 4], ['São Paulo', 5]]), { matched: 4, total: 5 })
})

test('matchGeoRows reports collisions as unmatched when they put the labels below 80%', () => {
  assert.deepEqual(
    matchGeoRows(index, 'choropleth', [['SP', 1], ['RJ', 2], ['MG', 3], ['São Paulo', 4], ['sao paulo', 5]]),
    { matched: 3, total: 5 },
  )
})
