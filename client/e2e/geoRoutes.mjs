// Serves GET /api/geo/:file from the committed geometry (shared/geo/data) for the specs: the fixture server has no such route. Only names listed
// in manifest.json are answered, the same allowlist the real route uses.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../shared/geo/data')
const manifest = JSON.parse(readFileSync(path.join(DATA, 'manifest.json'), 'utf8'))
const names = new Set(['manifest.json', ...manifest.files.map((f) => f.name)])

/** `hits` collects the names asked for; `fail(name)` may return true to abort that request. */
export async function routeGeo(page, { hits = [], fail = () => false } = {}) {
  await page.route('**/api/geo/*', async (route) => {
    const name = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop())
    hits.push(name)
    if (fail(name)) return route.abort('failed')
    if (!names.has(name)) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' })
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'cache-control': 'public, max-age=31536000, immutable' }, body: readFileSync(path.join(DATA, name)) })
  })
  return hits
}
