#!/usr/bin/env node
// Geometry pipeline for the map charts (charts C3, design-charts §5.2, ADR-C3).
//
// Natural Earth (countries, 1:110m) and IBGE (Brazilian UFs and municipalities) are simplified with
// mapshaper, projected with d3-geo and written as `{k, n, d, c}` features under shared/geo/data/, with a
// manifest of content-hashed names and a server-side key index. The app serves them same-origin
// (server/routes/geo.ts); nothing is fetched at runtime.
//
//   node scripts/geo/build-geo.mjs --download <new-empty-dir>     fetch the sources, then build
//   node scripts/geo/build-geo.mjs --src <dir> [--out <dir>]      build from sources already in <dir>
//
// <dir> holds ne.zip (or ne.geojson), uf.json, mun-<UF id>.json, estados.json and municipios.json. The
// downloaded files are untrusted data: they are only ever read as data (never executed or imported) and
// the directory is yours to delete afterwards. Re-running on the same sources is byte-identical: no
// timestamps, sorted features, rounded numbers, and the hash of every input in the manifest.
//
// Output grammar (shared/geo/types.ts): paths are absolute M/L/Z only, at 0.1 px, on a 1000 px wide box.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import mapshaper from 'mapshaper'
import { geoArea, geoConicEqualArea, geoEqualEarth, geoPath } from 'd3-geo'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const DEFAULT_OUT = path.join(ROOT, 'shared', 'geo', 'data')

export const SOURCES = {
  naturalEarth: 'https://naciscdn.org/naturalearth/110m/cultural/ne_110m_admin_0_countries.zip',
  ibgeApi: 'https://servicodados.ibge.gov.br/api',
}

/** What the real sources must contain; `expect: null` (tests on small fixtures) skips the guard. */
export const REAL_EXPECT = { worldMin: 170, worldMax: 180, ufs: 27, municipalities: 5570 }

const WIDTH = 1000
const EARTH_R = 6371008.8
/** Simplification tolerance in output pixels per layer (tuned to the §1.3 size budgets). */
export const TOLERANCE_PX = { world: 0.35, 'br-uf': 0.3, 'br-mun-all': 0.5, 'br-mun-uf': 0.3 }
const BR_PARALLELS = [-2, -22]
const BR_ROTATE = [54, 0]

// ---- small helpers ----------------------------------------------------------------------------

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex')
const round6 = (v) => Math.round(v * 1e6) / 1e6
const r1 = (v) => {
  const r = Math.round(v * 10) / 10
  return Object.is(r, -0) ? 0 : r
}
export function fold(s) {
  return String(s)
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}
const byKey = (a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0)
const OWNED = /^(?:world|br-uf|br-mun(?:-[A-Z]{2})?|keys\.(?:world|br-uf|br-mun))\.[0-9a-f]{10}\.json$/

// ---- reading sources --------------------------------------------------------------------------

/** GeoJSON features (lon/lat) out of whatever mapshaper reads: zipped shapefile, TopoJSON or GeoJSON. */
async function readFeatures(buf, name) {
  const out = await mapshaper.applyCommands(`-i ${name} -o format=geojson`, { [name]: buf })
  for (const [n, data] of Object.entries(out)) {
    if (/VERSION/i.test(n)) continue
    const g = JSON.parse(data.toString('utf8'))
    if (g.type === 'FeatureCollection' && g.features.length && g.features[0].geometry) return g.features
  }
  throw new Error(`${name}: no polygon layer found`)
}

function readSource(srcDir, names) {
  for (const n of names) {
    const p = path.join(srcDir, n)
    if (fs.existsSync(p)) return { name: n, buf: fs.readFileSync(p) }
  }
  throw new Error(`missing source file ${names.join(' or ')} in ${srcDir}`)
}

// ---- projection and paths ---------------------------------------------------------------------

/** A projection the runtime can rebuild from the stored numbers (rounded first, so path and params agree). */
function makeProjection(type, features) {
  const make = () => (type === 'equalEarth' ? geoEqualEarth() : geoConicEqualArea().parallels(BR_PARALLELS).rotate(BR_ROTATE))
  const p = make()
  p.fitWidth(WIDTH, { type: 'FeatureCollection', features })
  const scale = round6(p.scale())
  const translate = p.translate().map(round6)
  p.scale(scale).translate(translate)
  const bounds = geoPath(p).bounds({ type: 'FeatureCollection', features })
  const h = Math.ceil(bounds[1][1])
  const params = { type, scale, translate }
  if (type === 'conicEqualArea') Object.assign(params, { rotate: BR_ROTATE, parallels: BR_PARALLELS })
  return { projection: p, params, viewBox: [WIDTH, h] }
}

/** d3 orients exterior rings clockwise on the sphere: flip any polygon that covers more than a hemisphere. */
function rewind(geometry) {
  const flip = (poly) => poly.map((ring) => [...ring].reverse())
  const fix = (poly) => (geoArea({ type: 'Polygon', coordinates: poly }) > 2 * Math.PI ? flip(poly) : poly)
  if (geometry.type === 'Polygon') return { type: 'Polygon', coordinates: fix(geometry.coordinates) }
  if (geometry.type === 'MultiPolygon') return { type: 'MultiPolygon', coordinates: geometry.coordinates.map(fix) }
  throw new Error(`unsupported geometry ${geometry.type}`)
}

const polygonsOf = (g) => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates)

/** Collects the rings d3 streams (moveTo/lineTo/closePath) instead of building an SVG string. */
function ringCollector() {
  const rings = []
  let cur = null
  return {
    rings,
    moveTo(x, y) {
      cur = [[x, y]]
    },
    lineTo(x, y) {
      cur.push([x, y])
    },
    closePath() {
      if (cur) rings.push(cur)
      cur = null
    },
    arc() {},
    rect() {},
  }
}

function signedArea(ring) {
  let a = 0
  for (let i = 0; i < ring.length; i++) {
    const [x0, y0] = ring[i]
    const [x1, y1] = ring[(i + 1) % ring.length]
    a += x0 * y1 - x1 * y0
  }
  return a / 2
}

/** Rounds to 0.1 px, drops repeated points and rings that collapsed to nothing. */
function cleanRing(ring) {
  const pts = []
  for (const [x, y] of ring) {
    const q = [r1(x), r1(y)]
    const last = pts[pts.length - 1]
    if (!last || last[0] !== q[0] || last[1] !== q[1]) pts.push(q)
  }
  while (pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop()
  if (pts.length < 3 || signedArea(pts) === 0) return null
  return pts
}

const ringToPath = (pts) => `M${pts.map(([x, y]) => `${x} ${y}`).join('L')}Z`

/** `{d, c}` for one feature: the absolute M/L/Z path and a label anchor in the largest piece. */
function featurePath(projection, geometry, fallbackCenter) {
  const g = rewind(geometry)
  const col = ringCollector()
  geoPath(projection, col)(g)
  const rings = col.rings.map(cleanRing).filter(Boolean)
  let d = rings.map(ringToPath).join('')
  // the largest piece (projected area) carries the anchor, so a region with islands is not labelled at sea
  let best = null
  for (const poly of polygonsOf(g)) {
    const a = geoPath(projection).area({ type: 'Polygon', coordinates: poly })
    if (!best || a > best.a) best = { a, poly }
  }
  let c = best ? geoPath(projection).centroid({ type: 'Polygon', coordinates: best.poly }) : [NaN, NaN]
  if (!Number.isFinite(c[0]) || !Number.isFinite(c[1])) c = fallbackCenter
  c = [r1(c[0]), r1(c[1])]
  if (!d) {
    // never lose a region: a tiny region that collapsed at 0.1 px keeps a 0.6 px mark at its anchor
    const [x, y] = c
    d = `M${x} ${y}L${r1(x + 0.6)} ${y}L${x} ${r1(y + 0.6)}Z`
  }
  return { d, c }
}

// ---- layers -----------------------------------------------------------------------------------

async function simplified(features, projection, toleranceKey, params) {
  const interval = Math.round((TOLERANCE_PX[toleranceKey] * EARTH_R) / params.scale)
  const input = JSON.stringify({ type: 'FeatureCollection', features })
  const out = await mapshaper.applyCommands(`-i in.json -simplify visvalingam interval=${interval} keep-shapes -o format=geojson precision=0.000001`, { 'in.json': input })
  const fc = JSON.parse(Object.values(out)[0].toString('utf8'))
  if (fc.features.length !== features.length) throw new Error(`simplify changed the feature count (${features.length} -> ${fc.features.length})`)
  return fc.features
}

/** One output file: fit, simplify, project, emit. `features` carry `properties.k` and `properties.n`. */
async function buildFile({ layer, scope, projType, toleranceKey, features }) {
  const { projection, params, viewBox } = makeProjection(projType, features.map((f) => ({ type: 'Feature', properties: {}, geometry: rewind(f.geometry) })))
  const simple = await simplified(features, projection, toleranceKey, params)
  const mid = [viewBox[0] / 2, viewBox[1] / 2]
  const out = simple.map((f) => ({ k: f.properties.k, n: f.properties.n, ...featurePath(projection, f.geometry, mid) }))
  const file = { v: 1, layer, ...(scope ? { scope } : {}), viewBox, projection: params, features: out.map(({ k, n, d, c }) => ({ k, n, d, c })) }
  return file
}

// ---- the build --------------------------------------------------------------------------------

/**
 * Builds every output from the sources in `srcDir` into `outDir` and returns the manifest.
 * `expect` is the count guard (REAL_EXPECT by default; null skips it, for tests on small sources).
 */
export async function buildGeo({ srcDir, outDir, expect = REAL_EXPECT, log = () => {} }) {
  const inputs = []
  const take = (names) => {
    const s = readSource(srcDir, names)
    inputs.push({ name: s.name, sha256: sha256(s.buf) })
    return s
  }

  // names and codes
  const estados = JSON.parse(take(['estados.json']).buf.toString('utf8'))
  const municipios = JSON.parse(take(['municipios.json']).buf.toString('utf8'))
  const ufById = new Map(estados.map((e) => [String(e.id), e]))
  const munName = new Map(municipios.map((m) => [String(m.id), m.nome]))

  // world
  const ne = take(['ne.zip', 'ne.geojson'])
  const neFeatures = await readFeatures(ne.buf, ne.name === 'ne.zip' ? 'ne.zip' : 'ne.json')
  const isoOr = (...vals) => vals.find((v) => v && v !== '-99') || null
  const world = neFeatures
    .map((f) => {
      const p = f.properties
      const k = isoOr(p.ISO_A3, p.ISO_A3_EH, p.ADM0_A3)
      if (!k) throw new Error(`a Natural Earth feature has no code: ${p.NAME_EN}`)
      return { k, geometry: f.geometry, a2: isoOr(p.ISO_A2, p.ISO_A2_EH), names: { pt: p.NAME_PT || p.NAME_EN, en: p.NAME_EN, es: p.NAME_ES || p.NAME_EN } }
    })
    .sort(byKey)
  if (new Set(world.map((w) => w.k)).size !== world.length) throw new Error('duplicate world keys')
  if (expect && (world.length < expect.worldMin || world.length > expect.worldMax)) throw new Error(`expected ${expect.worldMin}-${expect.worldMax} countries, got ${world.length}`)

  // UFs
  const ufFeatures = await readFeatures(take(['uf.json']).buf, 'uf.json')
  const ufs = ufFeatures
    .map((f) => {
      const e = ufById.get(String(f.properties.codarea))
      if (!e) throw new Error(`UF code ${f.properties.codarea} is not in estados.json`)
      return { k: `BR-${e.sigla}`, n: e.nome, code: Number(e.id), uf: e.sigla, geometry: f.geometry }
    })
    .sort(byKey)
  if (expect && ufs.length !== expect.ufs) throw new Error(`expected ${expect.ufs} UFs, got ${ufs.length}`)

  // municipalities, one source file per UF
  const muns = []
  for (const e of [...estados].sort((a, b) => a.id - b.id)) {
    const feats = await readFeatures(take([`mun-${e.id}.json`]).buf, `mun-${e.id}.json`)
    for (const f of feats) {
      const code = String(f.properties.codarea)
      const name = munName.get(code)
      if (name === undefined) throw new Error(`municipality ${code} is not in municipios.json`)
      if (!code.startsWith(String(e.id))) throw new Error(`municipality ${code} is not in UF ${e.sigla}`)
      muns.push({ k: code, n: name, uf: e.sigla, ufKey: `BR-${e.sigla}`, geometry: f.geometry })
    }
  }
  muns.sort(byKey)
  if (new Set(muns.map((m) => m.k)).size !== muns.length) throw new Error('duplicate municipality codes')
  if (expect && muns.length !== expect.municipalities) throw new Error(`expected ${expect.municipalities} municipalities, got ${muns.length}`)

  const asFeatures = (list, nameOf) => list.map((x) => ({ type: 'Feature', properties: { k: x.k, n: nameOf(x) }, geometry: x.geometry }))

  const files = [] // { layer, scope?, json }
  log(`world: ${world.length}`)
  files.push(await buildFile({ layer: 'world', projType: 'equalEarth', toleranceKey: 'world', features: asFeatures(world, (x) => x.names.en) }))
  log(`br-uf: ${ufs.length}`)
  files.push(await buildFile({ layer: 'br-uf', projType: 'conicEqualArea', toleranceKey: 'br-uf', features: asFeatures(ufs, (x) => x.n) }))
  log(`br-mun: ${muns.length}`)
  files.push(await buildFile({ layer: 'br-mun', projType: 'conicEqualArea', toleranceKey: 'br-mun-all', features: asFeatures(muns, (x) => x.n) }))
  for (const uf of ufs) {
    const inUf = muns.filter((m) => m.ufKey === uf.k)
    if (!inUf.length) continue
    files.push(await buildFile({ layer: 'br-mun', scope: uf.k, projType: 'conicEqualArea', toleranceKey: 'br-mun-uf', features: asFeatures(inUf, (x) => x.n) }))
  }

  // the server-side key index
  const uniq = (a) => [...new Set(a)]
  const keys = {
    world: world.map((w) => ({ k: w.k, a2: w.a2, n: w.names, f: uniq([fold(w.names.pt), fold(w.names.en), fold(w.names.es)]) })),
    'br-uf': ufs.map((u) => ({ k: u.k, code: u.code, uf: u.uf, n: u.n, f: fold(u.n) })),
    'br-mun': muns.map((m) => ({ k: m.k, name: m.n, uf: m.uf, f: fold(m.n) })),
  }

  // serialize, hash, write
  const outputs = []
  const emit = (prefix, layer, scope, value) => {
    const body = `${JSON.stringify(value)}\n`
    const hash = sha256(body)
    const name = `${prefix}.${hash.slice(0, 10)}.json`
    outputs.push({ name, body, entry: { name, layer, ...(scope ? { scope } : {}), bytes: Buffer.byteLength(body), sha256: hash, features: Array.isArray(value) ? value.length : value.features.length } })
  }
  for (const f of files) emit(f.scope ? `br-mun-${f.scope.slice(3)}` : f.layer, f.layer, f.scope, f)
  for (const [layer, list] of Object.entries(keys)) emit(`keys.${layer}`, layer, undefined, list)
  outputs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const manifest = {
    v: 1,
    sources: {
      naturalEarth: 'Natural Earth Admin 0 - Countries, 1:110m',
      ibge: 'IBGE malhas v3 (qualidade=minima) and localidades v1',
      inputs: inputs.sort((a, b) => (a.name < b.name ? -1 : 1)),
    },
    files: outputs.map((o) => o.entry),
  }

  fs.mkdirSync(outDir, { recursive: true })
  for (const f of fs.readdirSync(outDir)) if (OWNED.test(f)) fs.rmSync(path.join(outDir, f))
  for (const o of outputs) fs.writeFileSync(path.join(outDir, o.name), o.body)
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest)}\n`)
  return manifest
}

// ---- downloading (the only place that touches the network) -------------------------------------

async function get(url, accept) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, { headers: accept ? { accept } : {}, signal: AbortSignal.timeout(120_000) })
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`)
      return Buffer.from(await r.arrayBuffer())
    } catch (e) {
      if (attempt >= 3) throw new Error(`download failed: ${url}: ${e.message}`)
      await new Promise((res) => setTimeout(res, 1000 * attempt))
    }
  }
}

export async function downloadSources(dir, log = () => {}) {
  fs.mkdirSync(dir, { recursive: true })
  if (fs.readdirSync(dir).length) throw new Error(`${dir} is not empty: downloads go to their own new directory`)
  const api = SOURCES.ibgeApi
  const json = 'application/json'
  fs.writeFileSync(path.join(dir, 'ne.zip'), await get(SOURCES.naturalEarth))
  fs.writeFileSync(path.join(dir, 'estados.json'), await get(`${api}/v1/localidades/estados`, json))
  fs.writeFileSync(path.join(dir, 'municipios.json'), await get(`${api}/v1/localidades/municipios`, json))
  fs.writeFileSync(path.join(dir, 'uf.json'), await get(`${api}/v3/malhas/paises/BR?intrarregiao=UF&qualidade=minima&formato=application/json`, json))
  const estados = JSON.parse(fs.readFileSync(path.join(dir, 'estados.json'), 'utf8'))
  for (const e of estados.sort((a, b) => a.id - b.id)) {
    log(`download mun ${e.sigla}`)
    fs.writeFileSync(path.join(dir, `mun-${e.id}.json`), await get(`${api}/v3/malhas/estados/${e.id}?intrarregiao=municipio&qualidade=minima&formato=application/json`, json))
  }
}

// ---- CLI --------------------------------------------------------------------------------------

async function main(argv) {
  const arg = (n) => {
    const i = argv.indexOf(n)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const download = arg('--download')
  const srcDir = path.resolve(download || arg('--src') || '')
  if (!download && !arg('--src')) throw new Error('usage: build-geo.mjs (--download <new empty dir> | --src <dir>) [--out <dir>]')
  const outDir = path.resolve(arg('--out') || DEFAULT_OUT)
  const log = (m) => console.log(`[build-geo] ${m}`)
  if (download) await downloadSources(srcDir, log)
  const t0 = Date.now()
  const manifest = await buildGeo({ srcDir, outDir, log })
  for (const f of manifest.files) log(`${f.name} ${f.bytes} B ${f.features} features`)
  log(`done in ${Date.now() - t0} ms, ${manifest.files.length} files in ${outDir}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`[build-geo] ${e.message}`)
    process.exit(1)
  })
}
