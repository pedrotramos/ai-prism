// The client side of the map geometry channel (charts C5): GET /api/geo/:file for the manifest, the key index and one geometry file, each fetched
// the first time a map needs it and memoized (the names are content-hashed and served immutable, so a second map costs nothing). Same-origin only.
import { planMap } from '../components/blocks/mapModel.ts'
import type { MapPlan } from '../components/blocks/mapModel.ts'
import type { GeoKeyIndex } from '../../../shared/geo/match.ts'
import type { GeoLayerFile, GeoManifest, MunKey, UfKey, WorldKey } from '../../../shared/geo/types.ts'
import type { ChartSpec } from '../../../shared/chartSpec.ts'

export type JsonFetcher = (name: string) => Promise<unknown>

/** One path segment: a name is never allowed to climb out of /api/geo/. */
export const geoUrl = (name: string): string => `/api/geo/${encodeURIComponent(name)}`

export const fetchGeoJson: JsonFetcher = async (name) => {
  const r = await fetch(geoUrl(name))
  if (!r.ok) throw new Error(`geo: HTTP ${r.status} for ${name}`)
  return r.json()
}

const json = new Map<string, Promise<unknown>>()
const indexes = new Map<boolean, Promise<GeoKeyIndex>>()

export function resetGeoCache(): void {
  json.clear()
  indexes.clear()
}

// a failed fetch is forgotten, so Try again makes a new request instead of replaying the failure
function memo<T>(cache: Map<never, Promise<T>> | Map<string, Promise<unknown>>, key: string, make: () => Promise<T>): Promise<T> {
  const c = cache as Map<string, Promise<T>>
  const hit = c.get(key)
  if (hit) return hit
  const p = make()
  c.set(key, p)
  p.catch(() => c.delete(key))
  return p
}

/** The key index matchGeo reads. The 370 KB municipality keys are loaded only on `muns: true` (a UF or country map never needs them). */
export function loadGeoIndex(fetchJson: JsonFetcher, o: { muns: boolean }): Promise<GeoKeyIndex> {
  const cached = indexes.get(o.muns)
  if (cached) return cached
  const p = (async (): Promise<GeoKeyIndex> => {
    const get = (name: string) => memo(json, name, () => fetchJson(name))
    const manifest = (await get('manifest.json')) as GeoManifest
    const keysOf = (layer: string) => manifest.files.find((f) => f.name.startsWith('keys.') && f.layer === layer)
    const geoOf = (layer: string) => manifest.files.filter((f) => !f.name.startsWith('keys.') && f.layer === layer)
    const whole = (layer: string) => geoOf(layer).find((f) => !f.scope)?.name
    const munByUf: Record<string, string> = {}
    for (const f of geoOf('br-mun')) if (f.scope) munByUf[f.scope.replace(/^BR-/, '')] = f.name
    const files = { world: whole('world'), 'br-uf': whole('br-uf'), 'br-mun': whole('br-mun'), munByUf }
    const [wk, uk] = [keysOf('world'), keysOf('br-uf')]
    if (!files.world || !files['br-uf'] || !files['br-mun'] || !wk || !uk) throw new Error('geo: the manifest is incomplete')
    const [world, ufs] = await Promise.all([get(wk.name) as Promise<WorldKey[]>, get(uk.name) as Promise<UfKey[]>])
    const mk = keysOf('br-mun')
    const muns = o.muns && mk ? ((await get(mk.name)) as MunKey[]) : []
    return { world, ufs, muns, files: files as GeoKeyIndex['files'] }
  })()
  indexes.set(o.muns, p)
  p.catch(() => indexes.delete(o.muns))
  return p
}

export interface ResolvedMap {
  plan: MapPlan
  file: GeoLayerFile
}

/** What a map spec draws from: the plan and the geometry file. null = the spec does not read as a map (under 80% of regions resolve): a table. Rejects when a fetch fails. */
export async function resolveMap(spec: ChartSpec, fetchJson: JsonFetcher = fetchGeoJson): Promise<ResolvedMap | null> {
  let plan = planMap(spec, await loadGeoIndex(fetchJson, { muns: false }))
  if (!plan && spec.type === 'choropleth') plan = planMap(spec, await loadGeoIndex(fetchJson, { muns: true }))
  if (!plan) return null
  const file = (await memo(json, plan.file, () => fetchJson(plan!.file))) as GeoLayerFile
  if (!file || !Array.isArray(file.features) || !Array.isArray(file.viewBox)) throw new Error('geo: the geometry file is malformed')
  return { plan, file }
}
