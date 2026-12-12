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
// first read, so a truncated or tampered file is never served (404 for that name; a missing manifest or data folder is
// 503). The data ships as files next to the code (source_code_path ./), like server/migrations: found from the source
// tree, the bundle (server-dist/) or the cwd.
//
// Reads are fail-closed (the same 404 whatever the reason): a name that is a symlink, resolves outside the data folder,
// is not a regular file, or is larger than MAX_FILE_BYTES is never opened for reading, and the memoized bytes are
// bounded by MAX_CACHE_BYTES (least recently used out first).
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

/** Largest committed file is br-mun at 1,295,872 B (design §1.3 budget 3.5 MB); 2 MiB leaves headroom for a regenerated build. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024
/** The whole committed set is about 3.6 MB; 8 MiB holds it all with room, and bounds memory whatever the manifest lists. */
export const MAX_CACHE_BYTES = 8 * 1024 * 1024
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
  /** the manifest, pinned (it is the allowlist) */
  manifest: Buffer
  /** least recently used first (Map insertion order); total bytes <= MAX_CACHE_BYTES */
  buffers: Map<string, Buffer>
  cachedBytes: number
}

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')

/**
 * Reads `name` from `dir` only if it is a regular file, not a symlink, that stays inside `dir` and is at most MAX_FILE_BYTES.
 * The size is checked on the opened descriptor before any byte is read (O_NOFOLLOW closes the lstat-to-open race).
 * `name` is a manifest key (the caller checked it), never request input. Returns null for every refusal.
 */
function readContained(dir: string, name: string): Buffer | null {
  let fd: number | null = null
  try {
    const file = path.join(dir, name)
    if (fs.lstatSync(file).isSymbolicLink()) return null
    const root = fs.realpathSync(dir)
    const real = fs.realpathSync(file)
    if (!real.startsWith(root + path.sep)) return null
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null
    const buf = Buffer.alloc(st.size)
    let off = 0
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off)
      if (n === 0) break
      off += n
    }
    return off === st.size ? buf : null
  } catch {
    return null
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

export default function registerGeoRoutes(app: Express, deps: GeoRouteDeps = {}) {
  let loaded: Loaded | null = null

  function load(): Loaded | null {
    if (loaded) return loaded
    const dir = deps.dir ?? geoDataDir()
    if (!dir) return null
    try {
      const raw = readContained(dir, 'manifest.json')
      if (!raw) throw new Error('manifest.json is not a regular file inside the data folder, or is too large')
      const manifest = JSON.parse(raw.toString('utf8')) as GeoManifest
      const names = new Map<string, string | null>([['manifest.json', null]])
      for (const f of manifest.files) if (typeof f.name === 'string' && /^[A-Za-z0-9._-]+$/.test(f.name)) names.set(f.name, f.sha256)
      loaded = { dir, names, manifestHash: sha(raw), manifest: raw, buffers: new Map(), cachedBytes: 0 }
      return loaded
    } catch (e) {
      logger.error(`geo: cannot read the manifest (${(e as Error).message})`)
      return null
    }
  }

  function read(l: Loaded, name: string): Buffer | null {
    if (name === 'manifest.json') return l.manifest
    const hit = l.buffers.get(name)
    if (hit) {
      l.buffers.delete(name) // refresh recency
      l.buffers.set(name, hit)
      return hit
    }
    const buf = readContained(l.dir, name)
    if (!buf) {
      logger.error(`geo: ${name} is not a readable regular file inside the data folder within ${MAX_FILE_BYTES} bytes`)
      return null
    }
    if (sha(buf) !== l.names.get(name)) {
      logger.error(`geo: ${name} does not match the manifest hash`)
      return null
    }
    for (const [k, v] of l.buffers) {
      if (l.cachedBytes + buf.length <= MAX_CACHE_BYTES) break
      l.buffers.delete(k)
      l.cachedBytes -= v.length
    }
    l.buffers.set(name, buf)
    l.cachedBytes += buf.length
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
