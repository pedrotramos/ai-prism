// The key index behind matchGeo (shared/geo/match.ts), read from shared/geo/data with fs and memoized (charts C4).
//
// The data is the one /api/geo serves (server/routes/geo.ts finds the folder the same way). Each keys.* file is checked against the
// manifest's sha256, so a truncated or tampered file is never used; any problem returns null and the callers skip geography (fail-soft:
// a chart without geo is still a chart).
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { geoDataDir } from './routes/geo.ts'
import { logger } from './log.ts'
import type { GeoKeyIndex } from '../shared/geo/match.ts'
import type { GeoManifest, GeoManifestFile, MunKey, UfKey, WorldKey } from '../shared/geo/types.ts'

const MAX_KEYS_BYTES = 4 * 1024 * 1024
const memo = new Map<string, GeoKeyIndex | null>()

function readKeys<T>(dir: string, f: GeoManifestFile | undefined): T[] | null {
  if (!f || !/^[A-Za-z0-9._-]+$/.test(f.name)) return null
  const buf = fs.readFileSync(path.join(dir, f.name))
  if (buf.length > MAX_KEYS_BYTES || crypto.createHash('sha256').update(buf).digest('hex') !== f.sha256) return null
  const v = JSON.parse(buf.toString('utf8'))
  return Array.isArray(v) ? (v as T[]) : null
}

/** The key index, or null when the data folder is missing or fails its manifest check. Memoized per folder. */
export function loadGeoKeyIndex(dir: string | null = geoDataDir()): GeoKeyIndex | null {
  if (!dir) return null
  if (memo.has(dir)) return memo.get(dir)!
  let out: GeoKeyIndex | null = null
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as GeoManifest
    const keysOf = (layer: string) => manifest.files.find((f) => f.name.startsWith('keys.') && f.layer === layer)
    const geoOf = (layer: string) => manifest.files.filter((f) => !f.name.startsWith('keys.') && f.layer === layer)
    const world = readKeys<WorldKey>(dir, keysOf('world'))
    const ufs = readKeys<UfKey>(dir, keysOf('br-uf'))
    const muns = readKeys<MunKey>(dir, keysOf('br-mun'))
    const wholeOf = (layer: string) => geoOf(layer).find((f) => !f.scope)?.name
    const munByUf: Record<string, string> = {}
    for (const f of geoOf('br-mun')) if (f.scope) munByUf[f.scope.replace(/^BR-/, '')] = f.name
    const files = { world: wholeOf('world'), 'br-uf': wholeOf('br-uf'), 'br-mun': wholeOf('br-mun'), munByUf }
    if (world && ufs && muns && files.world && files['br-uf'] && files['br-mun']) {
      out = { world, ufs, muns, files: files as GeoKeyIndex['files'] }
    }
  } catch (e) {
    logger.error(`geo: cannot build the key index (${(e as Error).message})`)
  }
  memo.set(dir, out)
  return out
}
