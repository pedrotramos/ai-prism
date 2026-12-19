// The thumbnail routes over HTTP with the database layer faked (v2-scope charts-c7, design-charts §5.6). The SQL and RLS are proven in
// server/isolation.thumbnails.test.js. Pinned here: the headers of every response, the Cache-Control of each route, "missing" and "not yours" are one
// 404, the cache is read only after the access check, a stale revision is `no-store`, and the work per request is COUNTED (not timed):
// one access query plus one content query per miss, one access query per hit.
//
//   node --test server/domains/artifacts/routes/artifactThumbnails.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import registerArtifactThumbnailRoutes from './artifactThumbnails.ts'
import { createThumbnailCache, thumbnailKey } from '../thumbnails/cache.ts'
import { deckTemplateKey } from '../../../../shared/deckTokenStyle.ts'

const auth = (req: Request, _res: Response, next: NextFunction) => (Object.assign(req, { email: 'a@example.com', token: 'tok' }), next())
const TPL = { id: 1, primaryColor: '#123456', backgroundColor: '#ffffff', palette: [] }
const SLIDE = '<section><h1>Receita</h1></section>'
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox"

interface Counts { access: number; source: number; template: number; shareOpen: number; shareSource: number }
type Head = { revision: number; versionNo: number; title: string } | null

async function withApp(over: Record<string, unknown>, fn: (url: string, n: Counts, cache: ReturnType<typeof createThumbnailCache>) => Promise<void>) {
  const n: Counts = { access: 0, source: 0, template: 0, shareOpen: 0, shareSource: 0 }
  const cache = createThumbnailCache()
  const app = express()
  registerArtifactThumbnailRoutes(app, {
    auth,
    ensureReady: async () => {},
    withTx: async (_e: string, _t: string, f: (c: unknown) => unknown) => f({}),
    readAccess: async (): Promise<Head> => (n.access++, { revision: 5, versionNo: 3, title: 'Deck' }),
    readSource: async (_c: unknown, _e: string, kind: string, _id: string, o: { versionNo: number | null }) => (n.source++, kind === 'deck' ? { kind, title: 'Deck', slide: o.versionNo ? `<section><h1>V${o.versionNo}</h1></section>` : SLIDE, ...(o.versionNo ? {} : { revision: 5 }) } : kind === 'document' ? { kind, title: 'Doc', markdown: '# Plano' } : { kind, title: 'S', spec: { sheets: [] } }),
    openShare: async () => (n.shareOpen++, { shareId: '9', kind: 'deck', artifactId: '7', access: 'versions' }),
    readShareSource: async (_c: unknown, _s: unknown, v: number) => (n.shareSource++, [3, 7].includes(v) ? { kind: 'deck', title: 'Deck', slide: `<section><h1>V${v}</h1></section>` } : null),
    getTemplate: async () => (n.template++, TPL),
    cache,
    flag: () => undefined,
    ...over,
  } as never)
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, n, cache)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
  }
}

test('the head at its current revision: 200 SVG, every security header, immutable for a year, private', async () => {
  await withApp({}, async (url) => {
    const r = await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('content-type'), 'image/svg+xml; charset=utf-8')
    assert.equal(r.headers.get('content-security-policy'), CSP)
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(r.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.equal(r.headers.get('cache-control'), 'private, max-age=31536000, immutable')
    const svg = await r.text()
    assert.match(svg, /^<svg\b/)
    assert.match(svg, /Receita/)
  })
})

test('a stale revision serves the CURRENT head with no-store', async () => {
  await withApp({}, async (url) => {
    for (const q of ['r=4', 'r=99', '']) {
      const r = await fetch(`${url}/api/artifacts/deck/7/thumbnail?${q}`)
      assert.equal(r.status, 200, q)
      assert.equal(r.headers.get('cache-control'), 'private, no-store', q)
      assert.equal(r.headers.get('content-security-policy'), CSP, q)
    }
  })
})

test('a head moving between access and content is not cached immutable under the old revision', async () => {
  let revision = 5
  await withApp({
    readAccess: async () => ({ revision, versionNo: 3, title: 'Deck' }),
    readSource: async (_c: unknown, _e: string, kind: string) => {
      revision = 6
      return { kind, title: 'Deck', slide: '<section><h1>revision 6</h1></section>' }
    },
  }, async (url) => {
    const response = await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)
    assert.equal(response.status, 200)
    assert.match(await response.text(), /revision 6/)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
  })
})

test('a sealed version is immutable and reads THAT version, not the head', async () => {
  await withApp({}, async (url) => {
    const r = await fetch(`${url}/api/artifacts/deck/7/thumbnail?v=2`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('cache-control'), 'private, max-age=31536000, immutable')
    assert.match(await r.text(), /V2/)
  })
})

test('a legacy row (version_no 0): v1 is the head, any other version is a 404', async () => {
  await withApp({ readAccess: async () => ({ revision: 5, versionNo: 0, title: 'Old' }) }, async (url) => {
    const ok = await fetch(`${url}/api/artifacts/deck/7/thumbnail?v=1`)
    assert.equal(ok.status, 200)
    assert.match(await ok.text(), /Receita/, 'the head content')
    assert.equal((await fetch(`${url}/api/artifacts/deck/7/thumbnail?v=2`)).status, 404)
  })
})

test('missing and not-yours are the same 404 body, and nothing but the error key is in it', async () => {
  await withApp({ readAccess: async () => null }, async (url) => {
    const a = await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)
    const b = await fetch(`${url}/api/artifacts/deck/99999/thumbnail?r=5`)
    const c = await fetch(`${url}/api/artifacts/spreadsheet/7/thumbnail?v=2`)
    assert.deepEqual([a.status, b.status, c.status], [404, 404, 404])
    const bodies = await Promise.all([a, b, c].map((r) => r.text()))
    assert.equal(new Set(bodies).size, 1, 'one body for every way of not reading')
    assert.deepEqual(Object.keys(JSON.parse(bodies[0] as string)), ['error'])
  })
})

test('the cache is consulted only AFTER the access check: a primed key never serves a caller who cannot read', async () => {
  await withApp({ readAccess: async () => null }, async (url, n, cache) => {
    cache.set(thumbnailKey('deck', '7', { revision: 5 }, deckTemplateKey(TPL)), '<svg>SECRET</svg>')
    const r = await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)
    assert.equal(r.status, 404)
    assert.equal((await r.text()).includes('SECRET'), false)
    assert.equal(n.source, 0)
  })
})

test('work is counted: one access query plus one content query per miss, one access query per hit', async () => {
  await withApp({}, async (url, n) => {
    await (await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)).text()
    assert.deepEqual([n.access, n.source], [1, 1], 'miss')
    for (let i = 0; i < 4; i++) await (await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)).text()
    assert.deepEqual([n.access, n.source], [5, 1], 'four hits: an access query each, no content query')
    await (await fetch(`${url}/api/artifacts/deck/7/thumbnail?v=2`)).text()
    await (await fetch(`${url}/api/artifacts/deck/7/thumbnail?v=2`)).text()
    assert.deepEqual([n.access, n.source], [7, 2], 'a version is cached by its number')
  })
})

test('the template key of the cache comes from the SERVER, never from ?t= (one user cannot read another user\'s DS render)', async () => {
  await withApp({}, async (url, _n, cache) => {
    await (await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5&t=attacker`)).text()
    assert.notEqual(cache.get(thumbnailKey('deck', '7', { revision: 5 }, deckTemplateKey(TPL))), undefined)
    assert.equal(cache.get(thumbnailKey('deck', '7', { revision: 5 }, 'attacker')), undefined)
  })
})

test('nothing to draw is a 204 (no body, no-store) and the client falls back to the icon tile', async () => {
  await withApp({ readSource: async () => ({ kind: 'deck', title: 'Empty', slide: null }) }, async (url) => {
    const r = await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)
    assert.equal(r.status, 204)
    assert.equal(r.headers.get('content-type'), 'image/svg+xml; charset=utf-8')
    assert.equal(r.headers.get('cache-control'), 'private, no-store')
    assert.equal(r.headers.get('content-security-policy'), CSP)
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(await r.text(), '')
  })
})

test('spreadsheet and document artifacts compose too', async () => {
  await withApp({ readSource: async (_c: unknown, _e: string, kind: string) => (kind === 'document' ? { kind, title: 'Doc', markdown: '# Plano anual\n\ntexto' } : { kind, title: 'S', spec: { sheets: [{ name: 'S', blocks: [{ kind: 'table', columns: [{ header: 'a' }], rows: [['1']] }] }] } }) }, async (url) => {
    for (const kind of ['spreadsheet', 'document']) {
      const r = await fetch(`${url}/api/artifacts/${kind}/7/thumbnail?r=5`)
      assert.equal(r.status, 200, kind)
      assert.match(await r.text(), /^<svg\b/)
    }
  })
})

test('the served deck SVG re-sanitizes scripts, handlers, and external fetches', async () => {
  const hostileSlide = '<section onclick="alert(1)" style="background:url(https://evil.test/bg.png)"><script>alert(1)</script><img src="https://evil.test/pixel.png" onerror="alert(1)"><h1>safe text</h1></section>'
  await withApp({ readSource: async () => ({ kind: 'deck', title: 'Deck', slide: hostileSlide }) }, async (url) => {
    const response = await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)
    assert.equal(response.status, 200)
    const svg = await response.text()
    assert.match(svg, /safe text/)
    assert.doesNotMatch(svg, /<script\b|on(?:error|load|click)=|evil\.test|javascript:/i)
  })
})

test('a large design-system data URL is boxed before the 600 KB SVG cap', async () => {
  const hugeAsset = `data:image/png;base64,${'A'.repeat(600_000)}`
  await withApp({
    getTemplate: async () => ({ ...TPL, iconAssets: [{ id: 'huge', dataUrl: hugeAsset }] }),
    readSource: async () => ({ kind: 'deck', title: 'Deck', slide: '<section><p>keep this text</p><img data-ds-asset-id="huge" width="200" height="100"></section>' }),
  }, async (url) => {
    const response = await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)
    assert.equal(response.status, 200)
    const svg = await response.text()
    assert.ok(Buffer.byteLength(svg) <= 600_000)
    assert.match(svg, /keep this text/)
    assert.equal(svg.includes('data:image/png;base64,'), false)
  })
})

test('an image, an unknown kind and a malformed id are the same 404 and never reach the database', async () => {
  await withApp({}, async (url, n) => {
    const bodies = new Set<string>()
    for (const p of ['image/7', 'pdf/7', 'deck/abc', 'deck/1e3', 'deck/' + '9'.repeat(30)]) {
      const r = await fetch(`${url}/api/artifacts/${p}/thumbnail?r=1`)
      assert.equal(r.status, 404, p)
      bodies.add(await r.text())
    }
    assert.equal(bodies.size, 1)
    assert.equal(n.access, 0)
  })
})

test('malformed r and v are ignored or refused without touching content; v=0 and v=x are 404', async () => {
  await withApp({}, async (url) => {
    for (const q of ['v=0', 'v=x', 'v=-1', 'v=1.5', 'v=99999999999']) assert.equal((await fetch(`${url}/api/artifacts/deck/7/thumbnail?${q}`)).status, 404, q)
    const r = await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=abc`)
    assert.equal(r.headers.get('cache-control'), 'private, no-store')
  })
})

test('ARTIFACT_THUMBNAILS=off (or deck:off): the route draws nothing (204)', async () => {
  for (const flag of ['off', 'deck:off']) {
    await withApp({ flag: () => flag }, async (url, n) => {
      const r = await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)
      assert.equal(r.status, 204, flag)
      assert.equal(n.source, 0)
    })
  }
  await withApp({ flag: () => 'deck:off' }, async (url) => {
    assert.equal((await fetch(`${url}/api/artifacts/document/7/thumbnail?r=5`)).status, 200)
  })
})

test('a failing database never leaks: 404 for a lost-access error, 500 with no detail otherwise', async () => {
  await withApp({ readAccess: async () => { throw Object.assign(new Error('row-level security'), { code: '42501' }) } }, async (url) => {
    assert.equal((await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)).status, 404)
  })
  await withApp({ readAccess: async () => { throw new Error('connection to db.internal:5432 refused') } }, async (url) => {
    const r = await fetch(`${url}/api/artifacts/deck/7/thumbnail?r=5`)
    assert.equal(r.status, 500)
    assert.equal((await r.text()).includes('db.internal'), false)
  })
})

// ---- the share route -----------------------------------------------------------------------------------------------------------------------------------

const TOKEN = 'a'.repeat(22)

test('share: a listed version is 200 with private, no-cache and an ETag, plus every security header', async () => {
  await withApp({}, async (url) => {
    const r = await fetch(`${url}/api/shares/${TOKEN}/thumbnail?v=3`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('cache-control'), 'private, no-cache')
    assert.ok(r.headers.get('etag'))
    assert.equal(r.headers.get('content-security-policy'), CSP)
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(r.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.match(await r.text(), /V3/)
  })
})

test('share: revalidation re-checks access (304 only while the share is readable); a revoked share is 404 on the next request', async () => {
  let open = true
  let opened = 0
  await withApp({ openShare: async () => (opened++, open ? { shareId: '9', kind: 'deck', artifactId: '7', access: 'versions' } : null) }, async (url) => {
    const first = await fetch(`${url}/api/shares/${TOKEN}/thumbnail?v=3`)
    const etag = first.headers.get('etag') as string
    await first.text()
    const again = await fetch(`${url}/api/shares/${TOKEN}/thumbnail?v=3`, { headers: { 'if-none-match': etag } })
    assert.equal(again.status, 304)
    assert.equal(again.headers.get('content-type'), 'image/svg+xml; charset=utf-8')
    assert.equal(again.headers.get('content-security-policy'), CSP)
    assert.equal(again.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(opened, 2, 'the share was checked again')
    open = false
    const revoked = await fetch(`${url}/api/shares/${TOKEN}/thumbnail?v=3`, { headers: { 'if-none-match': etag } })
    assert.equal(revoked.status, 404)
  })
})

test('share: a version the share does not list, the head of a versions share, a malformed token or version: one 404', async () => {
  await withApp({}, async (url, n) => {
    const bodies = new Set<string>()
    for (const p of [`${TOKEN}/thumbnail?v=4`, `${TOKEN}/thumbnail`, `${TOKEN}/thumbnail?v=0`, `${TOKEN}/thumbnail?v=x`, 'short/thumbnail?v=3']) {
      const r = await fetch(`${url}/api/shares/${p}`)
      assert.equal(r.status, 404, p)
      bodies.add(await r.text())
    }
    assert.equal(bodies.size, 1)
    assert.ok(n.shareOpen <= 3, 'a malformed token never reaches the database')
  })
})

test('share: a versions grant is checked before a cached version is served', async () => {
  await withApp({}, async (url) => {
    const ownerResponse = await fetch(`${url}/api/artifacts/deck/7/thumbnail?v=4`)
    assert.equal(ownerResponse.status, 200)
    assert.match(await ownerResponse.text(), /V4/)
    const r = await fetch(`${url}/api/shares/${TOKEN}/thumbnail?v=4`)
    assert.equal(r.status, 404)
    assert.doesNotMatch(await r.text(), /private-v4/)
  })
})

test('share: a live share of an artifact serves the head (no version asked), through the artifact read rule', async () => {
  await withApp({ openShare: async () => ({ shareId: '9', kind: 'deck', artifactId: '7', access: 'live' }) }, async (url, n) => {
    const r = await fetch(`${url}/api/shares/${TOKEN}/thumbnail`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('cache-control'), 'private, no-cache')
    assert.match(await r.text(), /Receita/)
    assert.deepEqual([n.access, n.source], [1, 1])
  })
})

test('share: an all_versions grant serves the requested sealed version', async () => {
  // openThumbShare maps an all_versions grant to access: live; the route must still honor v.
  await withApp({
    openShare: async () => ({ shareId: '9', kind: 'deck', artifactId: '7', access: 'live' }),
    readSource: async (_c: unknown, _e: string, kind: string, _id: string, o: { versionNo: number | null }) => ({
      kind, title: 'Deck', slide: o.versionNo ? `<section><h1>V${o.versionNo}</h1></section>` : '<section><h1>HEAD</h1></section>',
    }),
  }, async (url) => {
    const r = await fetch(`${url}/api/shares/${TOKEN}/thumbnail?v=3`)
    assert.equal(r.status, 200)
    assert.match(await r.text(), /V3/)
  })
})
