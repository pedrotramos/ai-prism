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

async function serve(dir: string) {
  const app = express()
  registerGeoRoutes(app, { dir })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

test('a manifest-listed symlink cannot expose bytes outside the geometry directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-route-symlink-'))
  const dir = path.join(root, 'data')
  fs.mkdirSync(dir)
  const payload = Buffer.from('outside-file-secret')
  const target = path.join(root, 'outside.json')
  fs.writeFileSync(target, payload)
  fs.symlinkSync(target, path.join(dir, 'listed.json'))
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ v: 1, files: [{ name: 'listed.json', sha256: sha(payload) }] }))
  const s = await serve(dir)
  try {
    const r = await fetch(`${s.base}/api/geo/listed.json`)
    assert.equal(r.status, 404)
    assert.notEqual(await r.text(), payload.toString())
  } finally {
    await s.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a single geometry response is capped before its bytes are served or cached', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-route-large-'))
  const payload = Buffer.alloc(5 * 1024 * 1024, 0x61)
  fs.writeFileSync(path.join(dir, 'large.json'), payload)
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ v: 1, files: [{ name: 'large.json', sha256: sha(payload) }] }))
  const s = await serve(dir)
  try {
    const r = await fetch(`${s.base}/api/geo/large.json`)
    assert.ok(r.status >= 400, `5 MiB response unexpectedly served with status ${r.status}`)
  } finally {
    await s.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
