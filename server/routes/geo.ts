// GET /api/geo/:file: the committed map geometry (shared/geo/data, charts C3, design-charts §5.2 and §5.10).
//
// Public reference data (Natural Earth, IBGE): no identity, no per-user content, so it is the one `public` cache
// in the app. The route serves ONLY names listed in manifest.json (plus manifest.json itself): the request
// string is looked up in a Map and never joined into a path, so there is no traversal to guard against.
//
//   hashed files   Cache-Control: public, max-age=31536000, immutable   (the hash is in the name)
//   manifest.json  Cache-Control: public, max-age=300, must-revalidate  (its name is not content-addressed)
//
// Files are read once and memoized (the whole set is under 4 MB); each is checked against the manifest's sha256 on
// first read, so a truncated deploy answers 503 instead of broken geometry. The data ships as files next to the code
// (source_code_path ./), like server/migrations: found from the source tree, the bundle (server-dist/) or the cwd.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Express, Request, Response } from 'express'
import { logger } from '../log.ts'
import type { GeoManifest } from '../../shared/geo/types.ts'

export interface GeoRouteDeps {
  /** the folder holding manifest.json (default: shared/geo/data found from the code's location or the cwd) */
  dir?: string
}

const IMMUTABLE = 'public, max-age=31536000, immutable'
const MANIFEST_CACHE = 'public, max-age=300, must-revalidate'

function baseDir(): string {
  // bundled CJS (server-dist/index.cjs, legacy.cjs): __dirname is server-dist/; ESM (source, AppKit chunks): this file's URL
  if (typeof __dirname !== 'undefined') return __dirname
  return path.dirname(fileURLToPath(import.meta.url))
}

export function geoDataDir(): string | null {
  const base = baseDir()
  const candidates = [
    path.join(base, '..', 'shared', 'geo', 'data'), // server-dist/ -> shared/
    path.join(base, '..', '..', 'shared', 'geo', 'data'), // server/routes/ -> shared/
    path.join(process.cwd(), 'shared', 'geo', 'data'),
  ]
  return candidates.find((d) => fs.existsSync(path.join(d, 'manifest.json'))) ?? null
}

interface Loaded {
  dir: string
  /** served name -> sha256 the content must have (manifest.json: null) */
  names: Map<string, string | null>
  manifestHash: string
  buffers: Map<string, Buffer>
}

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')

export default function registerGeoRoutes(app: Express, deps: GeoRouteDeps = {}) {
  let loaded: Loaded | null = null

  function load(): Loaded | null {
    if (loaded) return loaded
    const dir = deps.dir ?? geoDataDir()
    if (!dir) return null
    try {
      const raw = fs.readFileSync(path.join(dir, 'manifest.json'))
      const manifest = JSON.parse(raw.toString('utf8')) as GeoManifest
      const names = new Map<string, string | null>([['manifest.json', null]])
      for (const f of manifest.files) if (typeof f.name === 'string' && /^[A-Za-z0-9._-]+$/.test(f.name)) names.set(f.name, f.sha256)
      loaded = { dir, names, manifestHash: sha(raw), buffers: new Map([['manifest.json', raw]]) }
      return loaded
    } catch (e) {
      logger.error(`geo: cannot read the manifest (${(e as Error).message})`)
      return null
    }
  }

  function read(l: Loaded, name: string): Buffer | null {
    const hit = l.buffers.get(name)
    if (hit) return hit
    let buf: Buffer
    try {
      buf = fs.readFileSync(path.join(l.dir, name)) // `name` is a manifest key (checked by the caller), never request input
    } catch {
      return null
    }
    if (sha(buf) !== l.names.get(name)) {
      logger.error(`geo: ${name} does not match the manifest hash`)
      return null
    }
    l.buffers.set(name, buf)
    return buf
  }

  function handler(req: Request, res: Response) {
    const l = load()
    if (!l) return res.status(503).json({ error: 'geo data unavailable' })
    const name = String(req.params.file)
    if (!l.names.has(name)) return res.status(404).json({ error: 'not found' })
    const buf = read(l, name)
    if (!buf) return res.status(404).json({ error: 'not found' })
    const hash = name === 'manifest.json' ? l.manifestHash : (l.names.get(name) as string)
    const etag = `"${hash.slice(0, 32)}"`
    res.setHeader('ETag', etag)
    res.setHeader('Cache-Control', name === 'manifest.json' ? MANIFEST_CACHE : IMMUTABLE)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (req.headers['if-none-match'] === etag) return res.status(304).end()
    res.type('application/json; charset=utf-8')
    res.setHeader('Content-Length', String(buf.length))
    return res.end(req.method === 'HEAD' ? undefined : buf)
  }

  app.get('/api/geo/:file', handler)
}
