import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import express from 'express'
// @ts-expect-error multer ships no types
import multer from 'multer'

const MiB = 1024 * 1024
const FILE_BYTES = 24 * MiB
const FILE_COUNT = 10
const BOUNDARY = 'qa-project-limit-regression'
const PARTS = Array.from({ length: FILE_COUNT }, (_, index) => Buffer.from(
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="files"; filename="f${index}.txt"\r\nContent-Type: text/plain\r\n\r\n`
))
const CRLF = Buffer.from('\r\n')
const TAIL = Buffer.from(`--${BOUNDARY}--\r\n`)
const CONTENT_LENGTH = PARTS.reduce((size, part) => size + part.length + FILE_BYTES + CRLF.length, TAIL.length)

test('10 project files below their per-file limits are accepted as one upload', { timeout: 90_000 }, async () => {
  const app = express()
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * MiB, files: FILE_COUNT } })
  const guard = await import('./uploadGuard.ts').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ERR_MODULE_NOT_FOUND') return null
    throw error
  })
  const handler = guard ? guard.guardUpload(upload.array('files'), guard.createUploadBudget()) : upload.array('files')
  app.post('/project-files', handler, (req, res) => {
    res.status(201).json({ files: (req as express.Request & { files?: unknown[] }).files?.length ?? 0 })
  })
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const chunk = Buffer.alloc(256 * 1024, 65)

  try {
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      let status: number | null = null
      let signalResponse!: () => void
      const responseStarted = new Promise<void>((resolveStarted) => { signalResponse = resolveStarted })
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/project-files',
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
          'content-length': String(CONTENT_LENGTH),
        },
      }, (res) => {
        status = res.statusCode ?? 0
        signalResponse()
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (part) => { body += part })
        res.on('end', () => {
          if (status !== 201) req.destroy()
          resolve({ status: status ?? 0, body })
        })
      })
      req.on('error', (error) => {
        if (status === null) reject(error)
      })
      const write = async (part: Buffer): Promise<boolean> => {
        if (status !== null) return false
        if (req.write(part)) return true
        const drained = await Promise.race([
          once(req, 'drain').then(() => true),
          responseStarted.then(() => false),
        ])
        return drained && status === null
      }
      void (async () => {
        try {
          outer: for (const part of PARTS) {
            if (!await write(part)) break
            for (let sent = 0; sent < FILE_BYTES;) {
              const size = Math.min(chunk.length, FILE_BYTES - sent)
              if (!await write(size === chunk.length ? chunk : chunk.subarray(0, size))) break outer
              sent += size
            }
            if (!await write(CRLF)) break
          }
          if (status === null) {
            if (await write(TAIL)) req.end()
          }
        } catch (error) {
          if (status === null) reject(error)
        }
      })()
    })

    assert.equal(response.status, 201, response.body)
    assert.deepEqual(JSON.parse(response.body), { files: FILE_COUNT })
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
