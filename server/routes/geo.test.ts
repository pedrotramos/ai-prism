// GET /api/geo/:file (charts C3): public reference geometry, served only by manifest name.
//
//   node --test server/routes/geo.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import type { AddressInfo } from 'node:net'

import registerGeoRoutes from './geo.ts'

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex')

function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-route-'))
  const world = JSON.stringify({ v: 1, layer: 'world', features: [] })
  const h = sha(world).slice(0, 10)
  const worldName = `world.${h}.json`
  fs.writeFileSync(path.join(dir, worldName), world)
  const manifest = JSON.stringify({ v: 1, files: [{ name: worldName, layer: 'world', bytes: world.length, sha256: sha(world), features: 0 }, { name: 'ghost.0123456789.json', layer: 'br-uf', bytes: 1, sha256: '0', features: 0 }] })
  fs.writeFileSync(path.join(dir, 'manifest.json'), manifest)
  // on disk but NOT in the manifest: must never be served
  fs.writeFileSync(path.join(dir, 'NOTICE'), 'notice text')
  fs.writeFileSync(path.join(dir, 'unlisted.json'), '{"secret":true}')
  fs.writeFileSync(path.join(path.dirname(dir), `${path.basename(dir)}-outside.json`), '{"outside":true}')
  return { dir, worldName, world, manifest }
}

async function serve(dir: string | undefined) {
  const app = express()
  registerGeoRoutes(app, dir === undefined ? {} : { dir })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { base, close: () => new Promise((r) => server.close(r)) }
}

test('a manifest name is served as JSON, public and immutable, with an ETag', async () => {
  const { dir, worldName, world } = makeDir()
  const s = await serve(dir)
  try {
    const r = await fetch(`${s.base}/api/geo/${worldName}`)
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type') || '', /^application\/json/)
    assert.equal(r.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(await r.text(), world)
    const etag = r.headers.get('etag')
    assert.ok(etag)
    const again = await fetch(`${s.base}/api/geo/${worldName}`, { headers: { 'if-none-match': etag! } })
    assert.equal(again.status, 304)
  } finally {
    await s.close()
  }
})

test('manifest.json is served too, revalidated (its name is not content-hashed)', async () => {
  const { dir, manifest } = makeDir()
  const s = await serve(dir)
  try {
    const r = await fetch(`${s.base}/api/geo/manifest.json`)
    assert.equal(r.status, 200)
    assert.equal(await r.text(), manifest)
    assert.match(r.headers.get('cache-control') || '', /^public, max-age=\d+, must-revalidate$/)
  } finally {
    await s.close()
  }
})

test('only manifest names are served: unlisted files, NOTICE and traversal are all the same 404', async () => {
  const { dir } = makeDir()
  const outside = `${path.basename(dir)}-outside.json`
  const s = await serve(dir)
  try {
    const attempts = [
      'unlisted.json',
      'NOTICE',
      'ghost.0123456789.json', // listed, missing on disk
      `..%2f${outside}`,
      `%2e%2e%2f${outside}`,
      `..%5c${outside}`,
      '..%2f..%2fpackage.json',
      '%2e%2e/%2e%2e/package.json',
      'manifest.json%00.png',
      'manifest.json/..%2funlisted.json',
      'MANIFEST.JSON',
      '%2Fetc%2Fpasswd',
      '',
    ]
    for (const a of attempts) {
      const r = await fetch(`${s.base}/api/geo/${a}`)
      assert.equal(r.status, 404, `GET /api/geo/${a} -> ${r.status}`)
      const body = await r.text()
      assert.ok(!body.includes('secret') && !body.includes('outside') && !body.includes('notice text'), `leak for ${a}`)
    }
    // raw (non-normalized) request lines reach the route as sent
    const raw = await new Promise<string>((resolve, reject) => {
      import('node:net').then(({ default: net }) => {
        const u = new URL(s.base)
        const sock = net.connect(Number(u.port), u.hostname, () => sock.write(`GET /api/geo/../geo/unlisted.json HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`))
        let out = ''
        sock.on('data', (d) => (out += d))
        sock.on('end', () => resolve(out))
        sock.on('error', reject)
      })
    })
    assert.match(raw, /^HTTP\/1\.1 404/)
    assert.ok(!raw.includes('secret'))
  } finally {
    await s.close()
  }
})

test('only GET and HEAD answer', async () => {
  const { dir, worldName } = makeDir()
  const s = await serve(dir)
  try {
    const head = await fetch(`${s.base}/api/geo/${worldName}`, { method: 'HEAD' })
    assert.equal(head.status, 200)
    const post = await fetch(`${s.base}/api/geo/${worldName}`, { method: 'POST', body: '{}' })
    assert.ok(post.status === 404 || post.status === 405)
  } finally {
    await s.close()
  }
})

test('a missing data folder answers 503, not a crash', async () => {
  const s = await serve(path.join(os.tmpdir(), 'geo-route-does-not-exist'))
  try {
    const r = await fetch(`${s.base}/api/geo/manifest.json`)
    assert.equal(r.status, 503)
    assert.deepEqual(await r.json(), { error: 'geo data unavailable' })
  } finally {
    await s.close()
  }
})

test('the default folder is the committed shared/geo/data: every manifest name answers byte-for-byte', async () => {
  const s = await serve(undefined)
  try {
    const m = await (await fetch(`${s.base}/api/geo/manifest.json`)).json()
    assert.ok(m.files.length >= 30)
    for (const f of m.files) {
      const r = await fetch(`${s.base}/api/geo/${f.name}`)
      assert.equal(r.status, 200, f.name)
      const buf = Buffer.from(await r.arrayBuffer())
      assert.equal(buf.length, f.bytes, f.name)
      assert.equal(sha(buf), f.sha256, f.name)
    }
  } finally {
    await s.close()
  }
})
