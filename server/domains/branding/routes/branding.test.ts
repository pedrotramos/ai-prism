import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import registerBrandingRoutes from './branding.ts'
import { extractBrandingFromFolder } from '../brandingAgent.ts'

// Lightweight HTTP route tests (no Postgres required for validation / SSRF / extraction checks)
async function withServer(fn: (baseUrl: string) => Promise<void>) {
  const app = express()
  app.use(express.json({ limit: '4mb' }))
  registerBrandingRoutes(app)
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const port = (server.address() as AddressInfo).port
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('branding routes enforce authentication and reject unauthenticated writes', async () => {
  const prevDev = process.env.LOCAL_DEV_MODE
  delete process.env.LOCAL_DEV_MODE
  try {
    await withServer(async (base) => {
      const r1 = await fetch(`${base}/api/branding`)
      assert.equal(r1.status, 401)
      const r2 = await fetch(`${base}/api/admin/branding`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, accentColor: '#F37021' }),
      })
      assert.equal(r2.status, 401)
      const r3 = await fetch(`${base}/api/admin/branding/extract-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com' }),
      })
      assert.equal(r3.status, 401)
    })
  } finally {
    if (prevDev !== undefined) process.env.LOCAL_DEV_MODE = prevDev
  }
})

test('extractBrandingFromFolder handles design-system JSON manifest and PPTX summary cleanly', async () => {
  const res = await extractBrandingFromFolder(
    {
      folderName: 'assai-design-system',
      files: [
        {
          path: '_ds_manifest.json',
          content: JSON.stringify({
            name: 'Assaí Atacadista',
            tokens: [
              { name: '--brand-primary', value: '#FF6B00' },
              { name: '--brand-secondary', value: '#003C71' },
            ],
            fonts: [{ family: 'DM Sans' }, { family: 'Inter' }],
          }),
        },
      ],
      pptxSummary: {
        name: 'Assaí',
        accentColor: '#FF6B00',
        backgroundColor: '#FFFFFF',
        headingFont: 'DM Sans',
        bodyFont: 'Inter',
      },
      language: 'pt',
    },
    { email: 'admin@example.com', token: '', language: 'pt' },
  )
  assert.equal(res.branding.enabled, true)
  assert.equal(res.branding.accentColor, '#FF6B00')
  assert.equal(res.branding.headingFont, 'DM Sans')
  assert.equal(res.branding.defaultTheme, 'light')
  assert.ok(res.branding.appName.includes('Assaí'))
})
