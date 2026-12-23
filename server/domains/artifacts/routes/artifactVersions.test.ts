import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import registerArtifactVersionRoutes from './artifactVersions.ts'

// The versions API over HTTP (v2-scope versioning-v3, design-versioning.md §4.7), with the database layer faked. The SQL is proven in
// server/isolation.versions.test.js. What is pinned here: the route shapes and status codes, "missing" and "not yours" are one answer, no error body ever
// carries content, the messages exist in pt, en and es, a 409 busy goes through the same helper as the save routes, and a version's export renders THAT
// version (never the head).
//
//   node --test server/domains/artifacts/routes/artifactVersions.test.ts

const auth = (req: Request, _res: Response, next: NextFunction) => (Object.assign(req, { email: 'a@example.com', token: 'tok' }), next())

type Call = unknown[]
interface Calls { state: Call[]; list: Call[]; get: Call[]; seal: Call[]; restore: Call[]; busy: Call[]; ops: Call[] }
const META = { versionNo: 2, title: 'Q3', source: 'studio_save', createdBy: 'a@example.com', createdAt: '2026-12-01T10:00:00.000Z', sealed: true, review: 'none', baseVersionNo: 1, bytes: 120 }
const VERSIONS: Record<string, Record<number, unknown>> = {
  deck: { 1: { ...META, versionNo: 1, kind: 'deck', artifactId: '7', title: 'Deck v1', content: { slides: ['<section>V1 SLIDE</section>'], meta: { format: 'html' } } } },
  spreadsheet: { 1: { ...META, versionNo: 1, kind: 'spreadsheet', artifactId: '7', title: 'Sheet v1', content: { spec: { sheets: [{ name: 'V1 SHEET', headers: ['a'], rows: [['1']] }] } } } },
  document: { 1: { ...META, versionNo: 1, kind: 'document', artifactId: '7', title: 'Doc v1', content: { markdown: '# DOC V1\n\ntexto da versão um' } } },
}

async function withApp(deps: Record<string, unknown>, fn: (url: string, calls: Calls) => Promise<void>) {
  const calls: Calls = { state: [], list: [], get: [], seal: [], restore: [], busy: [], ops: [] }
  const app = express()
  app.use(express.json())
  registerArtifactVersionRoutes(app, {
    auth,
    ensureReady: async () => {},
    getState: async (...a: Call) => (calls.state.push(a), { phase: 'idle', phaseUntil: null, versionNo: 3, revision: 9, draft: false }),
    listVersions: async (...a: Call) => (calls.list.push(a), { items: [META], draft: false, phase: 'idle', nextCursor: null }),
    getVersion: async (_e: string, _t: string, kind: string, _id: string, n: number) => (calls.get.push([kind, n]), VERSIONS[kind]?.[n] ?? null),
    sealDraft: async (...a: Call) => (calls.seal.push(a), { ok: true, versionNo: 4, revision: 10, created: true }),
    restoreVersion: async (...a: Call) => (calls.restore.push(a), { ok: true, versionNo: 4, revision: 10, created: true }),
    readBusy: async (...a: Call) => (calls.busy.push(a), { phase: 'reviewing', retryAfterMs: 42_000 }),
    getTemplate: async () => null,
    renderPptxFromOps: async (...a: Call) => (calls.ops.push(a), Buffer.from('PPTX')),
    ...deps,
  } as never)
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
  }
}
const post = (url: string, body: unknown = {}, headers: Record<string, string> = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const KINDS = ['deck', 'spreadsheet', 'document'] as const
/** the only keys an error body may carry: never content, never a title, never a claim */
const ERROR_KEYS = new Set(['error', 'code', 'message', 'phase', 'retryAfterMs', 'revision'])

// ---- reads --------------------------------------------------------------------------------------------------------------------------------------------

test('GET state: the cheap state, never the lease token; a missing or foreign artifact is the same 404', async () => {
  await withApp({}, async (url, calls) => {
    for (const kind of KINDS) {
      const r = await fetch(`${url}/api/artifacts/${kind}/7/state`)
      assert.equal(r.status, 200)
      assert.deepEqual(await r.json(), { phase: 'idle', phaseUntil: null, versionNo: 3, revision: 9, draft: false })
    }
    assert.deepEqual(calls.state[0], ['a@example.com', 'tok', 'deck', '7'])
  })
  await withApp({ getState: async () => null }, async (url) => {
    const r = await fetch(`${url}/api/artifacts/deck/7/state`)
    assert.equal(r.status, 404)
    const body = await r.json()
    assert.equal(body.error, 'artifact_not_found')
    assert.ok(Object.keys(body).every((k) => ERROR_KEYS.has(k)))
  })
})

test('GET state while a lease is live: the phase, when it lapses, and retryAfterMs; no claim anywhere', async () => {
  const live = { phase: 'reviewing', phaseUntil: '2026-12-04T10:02:00.000Z', versionNo: 3, revision: 9, draft: true, retryAfterMs: 42_000 }
  await withApp({ getState: async () => live }, async (url) => {
    const body = await (await fetch(`${url}/api/artifacts/spreadsheet/7/state`)).json()
    assert.deepEqual(body, live)
    assert.equal(JSON.stringify(body).toLowerCase().includes('claim'), false)
  })
})

test('invalid kind (an image has no versions), id and version number are 400 and never reach the database', async () => {
  await withApp({}, async (url, calls) => {
    for (const p of ['image/7/state', 'pdf/7/versions', 'deck/abc/state', 'deck/7/versions/zero', 'deck/7/versions/0', 'deck/7/versions/-1', 'deck/7/versions/1.5', 'deck/7/versions/99999999999']) {
      const r = await fetch(`${url}/api/artifacts/${p}`)
      assert.equal(r.status, 400, p)
      const body = await r.json()
      assert.match(body.error, /^invalid_(kind|id|version)$/, p)
      assert.ok(Object.keys(body).every((k) => ERROR_KEYS.has(k)), p)
    }
    assert.equal(calls.state.length + calls.list.length + calls.get.length, 0)
  })
})

test('GET versions: the page as is (newest first, nextCursor), the cursor goes down; 404 for a missing or foreign artifact', async () => {
  await withApp({}, async (url, calls) => {
    const r = await fetch(`${url}/api/artifacts/document/7/versions?cursor=8`)
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { items: [{ ...META, thumbnailUrl: '/api/artifacts/document/7/thumbnail?v=2&t=0' }], draft: false, phase: 'idle', nextCursor: null })
    assert.deepEqual(calls.list[0], ['a@example.com', 'tok', 'document', '7', { cursor: '8' }])
    const bad = await fetch(`${url}/api/artifacts/document/7/versions?cursor=abc`)
    assert.equal(bad.status, 400)
    assert.equal((await bad.json()).error, 'invalid_cursor')
  })
  await withApp({ listVersions: async () => null }, async (url) => {
    const r = await fetch(`${url}/api/artifacts/deck/7/versions`)
    assert.equal(r.status, 404)
    assert.equal((await r.json()).error, 'artifact_not_found')
  })
})

test('GET versions/:n returns the version with its content; 404 version_not_found for every way it can be unreadable, with no content', async () => {
  await withApp({}, async (url) => {
    const r = await fetch(`${url}/api/artifacts/deck/7/versions/1`)
    assert.equal(r.status, 200)
    assert.deepEqual((await r.json()).content, { slides: ['<section>V1 SLIDE</section>'], meta: { format: 'html' } })
    const missing = await fetch(`${url}/api/artifacts/deck/7/versions/5`)
    assert.equal(missing.status, 404)
    const body = await missing.json()
    assert.equal(body.error, 'version_not_found')
    assert.equal(body.code, 'version_not_found')
    assert.ok(Object.keys(body).every((k) => ERROR_KEYS.has(k)))
  })
  // an unreadable ARTIFACT is the same answer as a missing version: nothing confirms that it exists
  await withApp({ getVersion: async () => null }, async (url) => {
    const a = await (await fetch(`${url}/api/artifacts/deck/7/versions/1`)).json()
    const b = await (await fetch(`${url}/api/artifacts/deck/999/versions/1`)).json()
    assert.deepEqual(a, b)
  })
})

test('a database failure is a 500 internal_error with a localized message (pt, en, es) and no detail', async () => {
  const seen: Record<string, string> = {}
  for (const [lang, key] of [['pt-BR,pt;q=0.9', 'pt'], ['en-US,en;q=0.9', 'en'], ['es-AR,es;q=0.9', 'es'], ['', 'default']] as const) {
    await withApp({ listVersions: async () => { throw new Error('connection to 10.1.2.3 refused: password authentication failed') } }, async (url) => {
      const r = await fetch(`${url}/api/artifacts/deck/7/versions`, { headers: lang ? { 'accept-language': lang } : {} })
      assert.equal(r.status, 500)
      const body = await r.json()
      assert.deepEqual(Object.keys(body).sort(), ['code', 'error', 'message'], 'only the localized fields')
      assert.deepEqual([body.error, body.code], ['internal_error', 'internal_error'])
      assert.ok(typeof body.message === 'string' && body.message.length > 5 && body.message !== body.code)
      assert.equal(JSON.stringify(body).includes('10.1.2'), false, 'no detail of the failure')
      seen[key] = body.message
    })
  }
  assert.equal(new Set([seen.pt, seen.en, seen.es]).size, 3)
  assert.equal(seen.default, seen.pt, 'pt is the default')
})

test('every route\'s database failure (state, one version, export, save version, restore) is the same localized 500', async () => {
  const boom = async () => { throw new Error('relation "chat_decks" does not exist') }
  await withApp({ getState: boom, getVersion: boom, sealDraft: boom, restoreVersion: boom }, async (url) => {
    const rs = [
      await fetch(`${url}/api/artifacts/deck/7/state`, { headers: { 'accept-language': 'en' } }),
      await fetch(`${url}/api/artifacts/document/7/versions/1`, { headers: { 'accept-language': 'en' } }),
      await fetch(`${url}/api/artifacts/document/7/versions/1/export`, { headers: { 'accept-language': 'en' } }),
      await post(`${url}/api/artifacts/deck/7/versions/1/export`, { slides: [{ ops: [] }] }, { 'accept-language': 'en' }),
      await post(`${url}/api/artifacts/deck/7/versions`, {}, { 'if-match': '9', 'accept-language': 'en' }),
      await post(`${url}/api/artifacts/deck/7/versions/1/restore`, {}, { 'if-match': '9', 'accept-language': 'en' }),
    ]
    for (const r of rs) {
      assert.equal(r.status, 500)
      const b = await r.json()
      assert.deepEqual([b.error, b.code, typeof b.message], ['internal_error', 'internal_error', 'string'])
      assert.equal(JSON.stringify(b).includes('chat_decks'), false)
    }
  })
})


// ---- writes -------------------------------------------------------------------------------------------------------------------------------------------

for (const [name, path] of [['save version', 'versions'], ['restore', 'versions/1/restore']] as const) {
  const key = name === 'restore' ? 'restore' : 'seal'
  test(`POST ${name}: If-Match is required (428), malformed is 400, and neither reaches the database`, async () => {
    await withApp({}, async (url, calls) => {
      const none = await post(`${url}/api/artifacts/deck/7/${path}`)
      assert.equal(none.status, 428)
      assert.equal((await none.json()).error, 'revision_required')
      for (const bad of ['abc', '0', '-3', '1.5']) {
        const r = await post(`${url}/api/artifacts/deck/7/${path}`, {}, { 'if-match': bad })
        assert.equal(r.status, 400, bad)
        assert.equal((await r.json()).error, 'deck_revision_invalid')
      }
      assert.equal(calls[key].length, 0)
    })
  })

  test(`POST ${name}: 200 {versionNo, revision}; the base revision (quoted or bare) goes down with the version number`, async () => {
    await withApp({}, async (url, calls) => {
      for (const hdr of ['9', '"9"']) {
        const r = await post(`${url}/api/artifacts/spreadsheet/7/${path}`, {}, { 'if-match': hdr })
        assert.equal(r.status, 200)
        assert.deepEqual(await r.json(), { versionNo: 4, revision: 10, created: true })
      }
      const sent = calls[key][0] as unknown[]
      assert.deepEqual(sent.slice(0, 5), ['a@example.com', 'tok', 'spreadsheet', '7', ...(name === 'restore' ? [1] : [9])].slice(0, 5))
      assert.equal(sent[sent.length - 1], 9)
    })
  })

  test(`POST ${name}: not_found is 404 (missing and not-yours alike), read_only is 403, a stale base is 409 <kind>_conflict; none carries content`, async () => {
    for (const kind of KINDS) {
      const cases: [Record<string, unknown>, number, string][] = [
        [{ ok: false, reason: 'not_found' }, 404, 'artifact_not_found'],
        [{ ok: false, reason: 'read_only' }, 403, 'artifact_read_only'],
        [{ ok: false, reason: 'conflict', revision: 12 }, 409, `${kind}_conflict`],
        [{ ok: false, reason: 'version_not_found' }, 404, 'version_not_found'],
      ]
      for (const [result, status, error] of cases) {
        if (name === 'save version' && result.reason === 'version_not_found') continue
        await withApp({ sealDraft: async () => result, restoreVersion: async () => result }, async (url) => {
          const r = await post(`${url}/api/artifacts/${kind}/7/${path}`, {}, { 'if-match': '9' })
          assert.equal(r.status, status, `${kind} ${error}`)
          const body = await r.json()
          assert.equal(body.error, error)
          assert.ok(Object.keys(body).every((k) => ERROR_KEYS.has(k)), `${kind} ${error}: ${Object.keys(body)}`)
          if (error.endsWith('_conflict')) assert.equal(body.revision, 12)
        })
      }
    }
  })

  test(`POST ${name}: a foreign lease is 409 <kind>_busy {phase, retryAfterMs} (the helper of the save routes), also when the database's 55006 fires`, async () => {
    for (const kind of KINDS) {
      await withApp({ sealDraft: async () => ({ ok: false, reason: 'busy', phase: 'generating', retryAfterMs: 61_000 }), restoreVersion: async () => ({ ok: false, reason: 'busy', phase: 'generating', retryAfterMs: 61_000 }) }, async (url) => {
        const r = await post(`${url}/api/artifacts/${kind}/7/${path}`, {}, { 'if-match': '9' })
        assert.equal(r.status, 409)
        const body = await r.json()
        assert.deepEqual([body.error, body.code, body.phase, body.retryAfterMs], [`${kind}_busy`, `${kind}_busy`, 'generating', 61_000])
        assert.ok(Object.keys(body).every((k) => ERROR_KEYS.has(k)))
      })
    }
    // a lease taken between the check and the write: the head trigger raises 55006, the route reads the lease and answers the same 409
    const raised = async () => { throw Object.assign(new Error('the artifact is being edited'), { code: '55006' }) }
    await withApp({ sealDraft: raised, restoreVersion: raised }, async (url, calls) => {
      const r = await post(`${url}/api/artifacts/document/7/${path}`, {}, { 'if-match': '9' })
      assert.equal(r.status, 409)
      const body = await r.json()
      assert.deepEqual([body.error, body.phase, body.retryAfterMs], ['document_busy', 'reviewing', 42_000])
      assert.equal(calls.busy.length, 1)
    })
  })
}

// ---- messages in pt, en and es ------------------------------------------------------------------------------------------------------------------------

test('every error message exists in pt, en and es (Accept-Language), defaults to pt, and is never empty or the code', async () => {
  const seen = new Map<string, Set<string>>()
  const note = (code: string, msg: string) => seen.set(code, (seen.get(code) ?? new Set()).add(msg))
  for (const lang of ['pt-BR,pt;q=0.9', 'en-US,en;q=0.9', 'es-AR,es;q=0.9', 'fr-FR', '']) {
    const headers: Record<string, string> = lang ? { 'accept-language': lang } : {}
    await withApp({ getState: async () => null, getVersion: async () => null, sealDraft: async () => ({ ok: false, reason: 'busy', phase: 'generating', retryAfterMs: 5000 }), restoreVersion: async () => ({ ok: false, reason: 'conflict', revision: 3 }) }, async (url) => {
      const rs = [
        await fetch(`${url}/api/artifacts/deck/7/state`, { headers }),
        await fetch(`${url}/api/artifacts/deck/7/versions/1`, { headers }),
        await post(`${url}/api/artifacts/deck/7/versions`, {}, { ...headers, 'if-match': '1' }),
        await post(`${url}/api/artifacts/deck/7/versions/1/restore`, {}, { ...headers, 'if-match': '1' }),
        await post(`${url}/api/artifacts/deck/7/versions`, {}, headers),
      ]
      for (const r of rs) {
        const b = await r.json()
        assert.ok(typeof b.message === 'string' && b.message.length > 10 && b.message !== b.code, `${lang}: ${b.code}`)
        note(`${b.code}|${lang.slice(0, 2)}`, b.message)
      }
    })
  }
  for (const code of ['artifact_not_found', 'version_not_found', 'deck_busy', 'deck_conflict', 'revision_required']) {
    const pt = [...(seen.get(`${code}|pt`) ?? [])][0]
    const en = [...(seen.get(`${code}|en`) ?? [])][0]
    const es = [...(seen.get(`${code}|es`) ?? [])][0]
    assert.ok(pt && en && es, code)
    assert.equal(new Set([pt, en, es]).size, 3, `${code}: three different languages`)
    assert.equal([...(seen.get(`${code}|fr`) ?? [])][0], pt, `${code}: an unknown language falls back to pt`)
    assert.equal([...(seen.get(`${code}|`) ?? [])][0], pt, `${code}: no header falls back to pt`)
  }
})

// ---- export -------------------------------------------------------------------------------------------------------------------------------------------

test('GET export of a spreadsheet renders the VERSION\'s spec (not the head\'s) as an .xlsx attachment with the artifact headers', async () => {
  const seen: unknown[] = []
  await withApp({ renderXlsx: async (spec: unknown) => (seen.push(spec), Buffer.from('XLSX')) }, async (url) => {
    const r = await fetch(`${url}/api/artifacts/spreadsheet/7/versions/1/export`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    assert.match(r.headers.get('content-disposition') ?? '', /^attachment; filename="Sheet_v1\.xlsx"$/)
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(Buffer.from(await r.arrayBuffer()).toString(), 'XLSX')
  })
  assert.equal((seen[0] as { title: string }).title, 'Sheet v1')
  assert.equal((seen[0] as { sheets: { name: string }[] }).sheets[0]!.name, 'V1 SHEET')
})

test('GET export of a document: docx by default, md with format=md; both from the version\'s markdown', async () => {
  const seen: unknown[] = []
  await withApp({ renderDocx: async (d: unknown) => (seen.push(d), Buffer.from('DOCX')) }, async (url) => {
    const docx = await fetch(`${url}/api/artifacts/document/7/versions/1/export`)
    assert.equal(docx.status, 200)
    assert.match(docx.headers.get('content-disposition') ?? '', /Doc_v1\.docx/)
    const md = await fetch(`${url}/api/artifacts/document/7/versions/1/export?format=md`)
    assert.equal(md.headers.get('content-type'), 'text/markdown; charset=utf-8')
    assert.equal(await md.text(), '# DOC V1\n\ntexto da versão um')
    const bad = await fetch(`${url}/api/artifacts/document/7/versions/1/export?format=exe`)
    assert.equal(bad.status, 400)
    assert.equal((await bad.json()).error, 'invalid_format')
  })
  assert.deepEqual(seen[0], { title: 'Doc v1', markdown: '# DOC V1\n\ntexto da versão um' })
})

test('export of an unreadable version is 404 version_not_found, whatever the kind; no renderer runs', async () => {
  let rendered = 0
  await withApp({ getVersion: async () => null, renderXlsx: async () => (rendered++, Buffer.from('x')), renderDocx: async () => (rendered++, Buffer.from('x')), renderPptxFromOps: async () => (rendered++, Buffer.from('x')) }, async (url) => {
    for (const kind of KINDS) {
      const r = kind === 'deck' ? await post(`${url}/api/artifacts/deck/7/versions/1/export`, { slides: [{ ops: [] }] }) : await fetch(`${url}/api/artifacts/${kind}/7/versions/1/export`)
      assert.equal(r.status, 404, kind)
      assert.equal((await r.json()).error, 'version_not_found')
    }
  })
  assert.equal(rendered, 0)
})

test('a deck\'s native .pptx is assembled from the paint-ops the client extracted off THAT version (POST), titled with the version\'s title', async () => {
  await withApp({}, async (url, calls) => {
    const ops = [{ w: 1280, h: 720, ops: [{ type: 'rect', x: 0, y: 0, w: 10, h: 10, fill: 'FF0000' }] }]
    const r = await post(`${url}/api/artifacts/deck/7/versions/1/export`, { slides: ops, embedFonts: false })
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation')
    assert.match(r.headers.get('content-disposition') ?? '', /^attachment; filename="Deck_v1\.pptx"$/)
    assert.equal(Buffer.from(await r.arrayBuffer()).toString(), 'PPTX')
    const [deck, slides] = calls.ops[0] as [{ title: string }, unknown]
    assert.equal(deck.title, 'Deck v1')
    assert.deepEqual(slides, ops)
    const none = await post(`${url}/api/artifacts/deck/7/versions/1/export`, { slides: [] })
    assert.equal(none.status, 400)
    assert.equal((await none.json()).error, 'no_slides')
  })
})

test('GET export of a deck has no native renderer on the server: 400 export_unsupported (the pptx is POST with the client\'s ops); a sheet cannot be POSTed', async () => {
  await withApp({}, async (url) => {
    const r = await fetch(`${url}/api/artifacts/deck/7/versions/1/export`)
    assert.equal(r.status, 400)
    assert.equal((await r.json()).error, 'export_unsupported')
    const p = await post(`${url}/api/artifacts/spreadsheet/7/versions/1/export`, {})
    assert.equal(p.status, 400)
  })
})

// ---- the QA r1 round: header-only If-Match, created, the slide-count guard, read access before 400 ----------------------------------------------------

for (const [name, path, key] of [['save version', 'versions', 'seal'], ['restore', 'versions/1/restore', 'restore']] as const) {
  test(`POST ${name}: a body baseRevision (or any body field) never replaces the If-Match header: 428, nothing reaches the database`, async () => {
    await withApp({}, async (url, calls) => {
      for (const body of [{ baseRevision: 9 }, { baseRevision: '9' }, { revision: 9 }, { baseRevision: 9, ifMatch: 9 }]) {
        const r = await post(`${url}/api/artifacts/deck/7/${path}`, body)
        assert.equal(r.status, 428, JSON.stringify(body))
        assert.equal((await r.json()).error, 'revision_required')
      }
      // a blank header is no header; a malformed one is 400 even when the body has a good revision
      assert.equal((await post(`${url}/api/artifacts/deck/7/${path}`, { baseRevision: 9 }, { 'if-match': '  ' })).status, 428)
      assert.equal((await post(`${url}/api/artifacts/deck/7/${path}`, { baseRevision: 9 }, { 'if-match': 'abc' })).status, 400)
      assert.equal(calls[key].length, 0)
    })
  })
}

test('POST save version and restore answer created: false for the no-op and true for a written version (both writes, the three kinds)', async () => {
  for (const kind of KINDS) {
    await withApp({ sealDraft: async () => ({ ok: true, versionNo: 3, revision: 9, created: false }) }, async (url) => {
      const r = await post(`${url}/api/artifacts/${kind}/7/versions`, {}, { 'if-match': '9' })
      assert.deepEqual(await r.json(), { versionNo: 3, revision: 9, created: false }, kind)
    })
    await withApp({ sealDraft: async () => ({ ok: true, versionNo: 4, revision: 10, created: true }), restoreVersion: async () => ({ ok: true, versionNo: 5, revision: 11, created: true }) }, async (url) => {
      assert.deepEqual(await (await post(`${url}/api/artifacts/${kind}/7/versions`, {}, { 'if-match': '9' })).json(), { versionNo: 4, revision: 10, created: true })
      assert.deepEqual(await (await post(`${url}/api/artifacts/${kind}/7/versions/1/restore`, {}, { 'if-match': '9' })).json(), { versionNo: 5, revision: 11, created: true })
    })
  }
})

test('deck export: the posted slide count must equal the version\'s; a mismatch is 400 export_slides_mismatch in pt, en and es, with no content, and the renderer never runs', async () => {
  const three = { ...(VERSIONS.deck![1] as object), content: { slides: ['<section>a</section>', '<section>b</section>', '<section>c</section>'], meta: {} } }
  const msgs: Record<string, string> = {}
  for (const [lang, key] of [['pt-BR', 'pt'], ['en-US', 'en'], ['es-AR', 'es']] as const) {
    await withApp({ getVersion: async () => three }, async (url, calls) => {
      for (const n of [0, 1, 2, 4, 5, 500]) {
        const r = await post(`${url}/api/artifacts/deck/7/versions/1/export`, { slides: Array.from({ length: n }, () => ({ ops: [] })) }, { 'accept-language': lang })
        assert.equal(r.status, 400, `${n} slides`)
        const b = await r.json()
        assert.equal(b.error, n === 0 ? 'no_slides' : 'export_slides_mismatch', `${n} slides`)
        assert.ok(Object.keys(b).every((k) => ERROR_KEYS.has(k)), `${n}: ${Object.keys(b)}`)
        assert.equal(JSON.stringify(b).includes('Deck v1') || JSON.stringify(b).includes('<section>'), false, 'no content, no title')
        if (n === 5) msgs[key] = b.message
      }
      assert.equal(calls.ops.length, 0, 'the renderer never ran')
    })
  }
  assert.equal(new Set(Object.values(msgs)).size, 3, 'pt, en and es differ')
  // the count that matches renders; a non-array and a non-object entry are refused before the renderer too
  await withApp({ getVersion: async () => three }, async (url, calls) => {
    assert.equal((await post(`${url}/api/artifacts/deck/7/versions/1/export`, { slides: [{ ops: [] }, { ops: [] }, { ops: [] }] })).status, 200)
    assert.equal(calls.ops.length, 1)
    for (const slides of ['x', { length: 3 }, [1, 2, 3], [null, {}, {}]]) {
      assert.equal((await post(`${url}/api/artifacts/deck/7/versions/1/export`, { slides })).status, 400, JSON.stringify(slides))
    }
    assert.equal(calls.ops.length, 1, 'still one render')
  })
})

test('deck export: a legacy version with a `slides` of the wrong shape counts as zero slides and is refused, not rendered', async () => {
  const odd = { ...(VERSIONS.deck![1] as object), content: { slides: 'not an array', meta: {} } }
  await withApp({ getVersion: async () => odd }, async (url, calls) => {
    const r = await post(`${url}/api/artifacts/deck/7/versions/1/export`, { slides: [{ ops: [] }] })
    assert.equal(r.status, 400)
    assert.equal((await r.json()).error, 'export_slides_mismatch')
    assert.equal(calls.ops.length, 0)
  })
})

test('GET export of a deck version reads first: an unreadable version is the same 404 version_not_found as a missing one, never the 400 export_unsupported', async () => {
  const seen: unknown[] = []
  await withApp({ getVersion: async () => null }, async (url) => {
    const stranger = await fetch(`${url}/api/artifacts/deck/7/versions/1/export`)
    const missing = await fetch(`${url}/api/artifacts/deck/99999/versions/9/export`)
    assert.equal(stranger.status, 404)
    assert.equal(missing.status, 404)
    const [a, b] = [await stranger.json(), await missing.json()]
    assert.equal(a.error, 'version_not_found')
    assert.deepEqual(a, b)
    seen.push(a)
  })
  // a readable version is the 400 (so the answer says "unsupported", and only to someone who may read it)
  await withApp({}, async (url, calls) => {
    const r = await fetch(`${url}/api/artifacts/deck/7/versions/1/export`)
    assert.equal(r.status, 400)
    assert.equal((await r.json()).error, 'export_unsupported')
    assert.equal(calls.get.length, 1, 'the version was read BEFORE the 400')
  })
  assert.equal(seen.length, 1)
})

// ---- QA r2: a weak validator never satisfies the strong If-Match of the two writes (RFC 9110 §13.1.1) ---------------------------------------------------------

for (const [name, path, key] of [['save version', 'versions', 'seal'], ['restore', 'versions/1/restore', 'restore']] as const) {
  test(`POST ${name}: a weak If-Match (W/"9", w/"9", W/9) is 400 <kind>_revision_invalid in pt, en and es, writes nothing, and a strong one still passes`, async () => {
    const msgs: Record<string, string> = {}
    for (const [lang, k] of [['pt-BR', 'pt'], ['en-US', 'en'], ['es-AR', 'es']] as const) {
      await withApp({}, async (url, calls) => {
        for (const weak of ['W/"9"', 'w/"9"', 'W/9']) {
          const r = await post(`${url}/api/artifacts/spreadsheet/7/${path}`, { baseRevision: 9 }, { 'if-match': weak, 'accept-language': lang })
          assert.equal(r.status, 400, weak)
          const b = await r.json()
          assert.deepEqual([b.error, b.code], ['spreadsheet_revision_invalid', 'spreadsheet_revision_invalid'], weak)
          assert.ok(Object.keys(b).every((x) => ERROR_KEYS.has(x)))
          msgs[k] = b.message
        }
        assert.equal(calls[key].length, 0, 'nothing reached the database')
        for (const strong of ['9', '"9"']) assert.equal((await post(`${url}/api/artifacts/spreadsheet/7/${path}`, {}, { 'if-match': strong })).status, 200, strong)
      })
    }
    assert.equal(new Set(Object.values(msgs)).size, 3)
  })
}

test('version metadata carries thumbnailUrl (the sealed version, immutable); ARTIFACT_THUMBNAILS=off makes it null', async () => {
  await withApp({}, async (url) => {
    const list = await (await fetch(`${url}/api/artifacts/deck/7/versions`)).json()
    assert.equal(list.items[0].thumbnailUrl, '/api/artifacts/deck/7/thumbnail?v=2&t=0')
    const one = await (await fetch(`${url}/api/artifacts/deck/7/versions/1`)).json()
    assert.equal(one.thumbnailUrl, '/api/artifacts/deck/7/thumbnail?v=1&t=0')
  })
  process.env.ARTIFACT_THUMBNAILS = 'off'
  try {
    await withApp({}, async (url) => {
      assert.equal((await (await fetch(`${url}/api/artifacts/deck/7/versions`)).json()).items[0].thumbnailUrl, null)
      assert.equal((await (await fetch(`${url}/api/artifacts/deck/7/versions/1`)).json()).thumbnailUrl, null)
    })
  } finally {
    delete process.env.ARTIFACT_THUMBNAILS
  }
})

describe("versioningV3Qa", () => {
  const auth = (req: Request, _res: Response, next: NextFunction) => (Object.assign(req, { email: 'qa@example.com', token: 'qa-token' }), next())
  const VERSION = {
    versionNo: 1, title: 'Deck v1', source: 'chat_create', createdBy: 'qa@example.com', createdAt: '2026-12-04T00:00:00.000Z',
    sealed: true, review: 'none', baseVersionNo: null, bytes: 100, kind: 'deck', artifactId: '7', content: { slides: [{ html: '<section>v1</section>' }], meta: {} },
  }

  async function withApp(deps: Record<string, unknown>, fn: (url: string, calls: { seal: unknown[][]; restore: unknown[][]; ops: unknown[][] }) => Promise<void>) {
    const calls = { seal: [] as unknown[][], restore: [] as unknown[][], ops: [] as unknown[][] }
    const app = express()
    app.use(express.json())
    registerArtifactVersionRoutes(app, {
      auth,
      ensureReady: async () => {},
      getState: async () => ({ phase: 'idle', phaseUntil: null, versionNo: 1, revision: 9, draft: false }),
      listVersions: async () => ({ items: [], draft: false, phase: 'idle', nextCursor: null }),
      getVersion: async () => VERSION,
      sealDraft: async (...args: unknown[]) => (calls.seal.push(args), { ok: true, versionNo: 2, revision: 10 }),
      restoreVersion: async (...args: unknown[]) => (calls.restore.push(args), { ok: true, versionNo: 2, revision: 10 }),
      readBusy: async () => ({ phase: 'reviewing', retryAfterMs: 1000 }),
      getTemplate: async () => null,
      renderXlsx: async () => Buffer.from('XLSX'),
      renderDocx: async () => Buffer.from('DOCX'),
      renderPptxFromOps: async (...args: unknown[]) => (calls.ops.push(args), Buffer.from('PPTX')),
      ...deps,
    } as never)
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls)
    } finally {
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
    }
  }
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })

  test('If-Match cannot be replaced with a body baseRevision', async () => {
    await withApp({}, async (url, calls) => {
      const r = await post(`${url}/api/artifacts/deck/7/versions`, { baseRevision: 9 })
      assert.equal(r.status, 428)
      assert.equal((await r.json()).error, 'revision_required')
      assert.equal(calls.seal.length, 0)
    })
  })

  test('deck export rejects a slide count that differs from the sealed version before rendering', async () => {
    await withApp({}, async (url, calls) => {
      const r = await post(`${url}/api/artifacts/deck/7/versions/1/export`, { slides: [{ ops: [] }, { ops: [] }] })
      assert.equal(r.status, 400)
      assert.equal((await r.json()).error, 'export_slides_mismatch')
      assert.equal(calls.ops.length, 0)
    })
  })

  test('write responses expose whether a new version was created', async () => {
    await withApp({ sealDraft: async () => ({ ok: true, versionNo: 1, revision: 9, created: false }) }, async (url) => {
      const r = await post(`${url}/api/artifacts/deck/7/versions`, {}, { 'if-match': '9' })
      assert.equal(r.status, 200)
      assert.deepEqual(await r.json(), { versionNo: 1, revision: 9, created: false })
    })
    await withApp({ restoreVersion: async () => ({ ok: true, versionNo: 2, revision: 10, created: true }) }, async (url) => {
      const r = await post(`${url}/api/artifacts/deck/7/versions/1/restore`, {}, { 'if-match': '9' })
      assert.equal(r.status, 200)
      assert.deepEqual(await r.json(), { versionNo: 2, revision: 10, created: true })
    })
  })

  test('500 version API errors include localized internal_error messages in pt, en and es', async () => {
    const messages: string[] = []
    for (const lang of ['pt-BR', 'en-US', 'es-AR']) {
      await withApp({ listVersions: async () => { throw new Error('database details must stay private') } }, async (url) => {
        const r = await fetch(`${url}/api/artifacts/deck/7/versions`, { headers: { 'accept-language': lang } })
        assert.equal(r.status, 500)
        const body = await r.json()
        assert.equal(body.code, 'internal_error')
        assert.ok(typeof body.message === 'string' && body.message.length > 10)
        messages.push(body.message)
      })
    }
    assert.equal(new Set(messages).size, 3)
  })

  // --- merged from versioningV3QaR2.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
  describe('versioningV3QaR2', () => {
  async function withApp(fn: (url: string, calls: unknown[][]) => Promise<void>) {
    const calls: unknown[][] = []
    const app = express()
    app.use(express.json())
    const write = async (...args: unknown[]) => (calls.push(args), { ok: true as const, versionNo: 2, revision: 10, created: true })
    registerArtifactVersionRoutes(app, {
      auth: (req: Request, _res: Response, next: NextFunction) => (Object.assign(req, { email: 'qa@example.com', token: 'qa-token' }), next()),
      ensureReady: async () => {},
      sealDraft: write,
      restoreVersion: write,
    })
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls)
    } finally {
      await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()))
    }
  }

  for (const [name, path] of [['save', 'versions'], ['restore', 'versions/1/restore']]) {
    test(`${name}: a weak If-Match cannot satisfy the version write precondition`, async () => {
      await withApp(async (url, calls) => {
        const r = await fetch(`${url}/api/artifacts/deck/7/${path}`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'if-match': 'W/"9"' }, body: JSON.stringify({ baseRevision: 9 }),
        })
        assert.equal(r.status, 400)
        assert.equal((await r.json()).code, 'deck_revision_invalid')
        assert.equal(calls.length, 0)
      })
    })
  }

  test('a valid If-Match header wins when a conflicting body revision is also present', async () => {
    await withApp(async (url, calls) => {
      const r = await fetch(`${url}/api/artifacts/deck/7/versions`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'if-match': '7' }, body: JSON.stringify({ baseRevision: 9 }),
      })
      assert.equal(r.status, 200)
      assert.equal(calls[0]?.[4], 7)
    })
  })
  })
})
