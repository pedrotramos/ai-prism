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

test('the per-file cap leaves headroom over the largest committed file, and the cache bound holds the whole committed set', async () => {
  const { MAX_FILE_BYTES, MAX_CACHE_BYTES } = await import('./geo.ts')
  const m = JSON.parse(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'shared', 'geo', 'data', 'manifest.json'), 'utf8'))
  const sizes = m.files.map((f: { bytes: number }) => f.bytes)
  assert.ok(MAX_FILE_BYTES >= Math.max(...sizes) * 1.5, 'cap is at least 1.5x the largest committed file')
  assert.ok(MAX_CACHE_BYTES >= sizes.reduce((a: number, b: number) => a + b, 0) * 2, 'cache holds the whole set with room')
})

test('a manifest-listed directory, or a file just over the cap, is a 404 and does not break the other names', async () => {
  const { MAX_FILE_BYTES } = await import('./geo.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-route-odd-'))
  const ok = Buffer.from('{"ok":true}')
  const over = Buffer.alloc(MAX_FILE_BYTES + 1, 0x20)
  fs.writeFileSync(path.join(dir, 'ok.json'), ok)
  fs.writeFileSync(path.join(dir, 'over.json'), over)
  fs.mkdirSync(path.join(dir, 'adir.json'))
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({ v: 1, files: [{ name: 'ok.json', sha256: sha(ok) }, { name: 'over.json', sha256: sha(over) }, { name: 'adir.json', sha256: sha('') }] }),
  )
  const s = await serve(dir)
  try {
    assert.equal((await fetch(`${s.base}/api/geo/over.json`)).status, 404)
    assert.equal((await fetch(`${s.base}/api/geo/adir.json`)).status, 404)
    const r = await fetch(`${s.base}/api/geo/ok.json`)
    assert.equal(r.status, 200)
    assert.equal(await r.text(), ok.toString())
  } finally {
    await s.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('past the cache bound the least recently used file is dropped and re-read, and every name still answers byte-for-byte', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-route-lru-'))
  const files: { name: string; sha256: string; buf: Buffer }[] = []
  for (let i = 0; i < 6; i++) {
    const buf = Buffer.alloc(1_600_000, 0x30 + i) // 6 x 1.6 MB = 9.6 MB > the 8 MiB bound, each under the per-file cap
    const name = `f${i}.json`
    fs.writeFileSync(path.join(dir, name), buf)
    files.push({ name, sha256: sha(buf), buf })
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ v: 1, files: files.map(({ name, sha256 }) => ({ name, sha256 })) }))
  const s = await serve(dir)
  try {
    for (const round of [0, 1]) {
      for (const f of files) {
        const r = await fetch(`${s.base}/api/geo/${f.name}`)
        assert.equal(r.status, 200, `${f.name} round ${round}`)
        assert.equal(sha(Buffer.from(await r.arrayBuffer())), f.sha256)
      }
    }
  } finally {
    await s.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
