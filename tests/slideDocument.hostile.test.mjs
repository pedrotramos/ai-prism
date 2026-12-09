// A hostile or sloppy DS stylesheet must never change the slide stage (design-slides §4.2, §6): the doc stays 1280x720.
// Rendered in a real Chromium; the stylesheet goes through the same deriveDsStylesheet the server uses, and ALSO raw (the layer alone must hold).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { buildSlideDocument } from '../shared/slideDocument.ts'
import { deriveDsStylesheet } from '../server/dsStylesheet.ts'

const HOSTILE = [
  'html,body{width:50px;height:50px;overflow:visible;margin:40px}',
  'section,.slide{width:9999px;height:1px;position:fixed;inset:50px;transform:scale(3);margin:80px}',
  '*{max-width:10px!important;min-height:2000px!important}',
  '@media all{section{width:1px!important;height:1px!important}}',
  '@supports (display:grid){.slide{height:5000px!important;width:1px!important}}',
  'body > section, :root > body > section{width:3px!important;position:absolute!important;top:300px!important}',
  '.card{padding:8px;background:#eee}',
].join('\n')
const SECTION = '<section class="slide"><div class="card">hostile</div></section>'

let browser
before(async () => {
  try { browser = await chromium.launch() } catch { browser = await chromium.launch({ channel: 'chrome' }) }
})
after(async () => { await browser?.close() })

async function stage(dsCss) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  await page.setContent(buildSlideDocument(SECTION, { primaryColor: '#123456', dsCss }, { version: 2, mode: 'view' }))
  const r = await page.evaluate(() => {
    const s = document.querySelector('section').getBoundingClientRect()
    const d = document.documentElement
    return { w: Math.round(s.width), h: Math.round(s.height), x: Math.round(s.left), y: Math.round(s.top), sw: d.scrollWidth, sh: d.scrollHeight, bw: Math.round(document.body.getBoundingClientRect().width) }
  })
  await page.close()
  return r
}

test('hostile css, derived the way the server does, leaves the stage at 1280x720 at the origin', async () => {
  const { css } = deriveDsStylesheet([{ group: 'Slides', html: `<style>${HOSTILE}</style><section>x</section>` }])
  assert.match(css, /\.card/)
  assert.deepEqual(await stage(css), { w: 1280, h: 720, x: 0, y: 0, sw: 1280, sh: 720, bw: 1280 })
})

test('the same css loaded RAW (no derivation) still cannot move the stage: the layer loses to the unlayered stage rules', async () => {
  const raw = HOSTILE.replace(/\s*!important/g, '')
  assert.deepEqual(await stage(raw), { w: 1280, h: 720, x: 0, y: 0, sw: 1280, sh: 720, bw: 1280 })
})

test('the DS look still applies inside the stage (the layer is loaded, not dropped)', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  await page.setContent(buildSlideDocument(SECTION, { dsCss: '.card{padding:13px}' }, { version: 2, mode: 'view' }))
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.card')).paddingLeft), '13px')
  await page.close()
})
