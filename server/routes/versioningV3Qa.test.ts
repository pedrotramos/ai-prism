import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import registerArtifactVersionRoutes from '../domains/artifacts/routes/artifactVersions.ts'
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
