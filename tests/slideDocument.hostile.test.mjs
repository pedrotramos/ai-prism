// A hostile or sloppy DS stylesheet must never change the slide stage (design-slides §4.2, §6): the doc stays 1280x720.
// Rendered in a real Chromium; the stylesheet goes through the same deriveDsStylesheet the server uses, and ALSO raw (the layer alone must hold).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { buildSlideDocument } from '../shared/slideDocument.ts'
import { deriveDsStylesheet } from '../server/domains/branding/dsStylesheet.ts'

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

test('hostile keyframe animations cannot resize or translate the stage', async () => {
  const css = deriveDsStylesheet([{
    group: 'Slides',
    html: '<style>section{animation:shrink-stage 10ms linear forwards}@keyframes shrink-stage{to{width:2px;height:3px;transform:translate(42px,11px)}}</style>',
  }]).css
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  try {
    await page.setContent(buildSlideDocument(SECTION, { primaryColor: '#123456', dsCss: css }, { version: 2, mode: 'view' }))
    await page.evaluate(async () => Promise.all(document.getAnimations().map((animation) => animation.finished)))
    const section = await page.evaluate(() => {
      const rect = document.querySelector('section').getBoundingClientRect()
      return { w: Math.round(rect.width), h: Math.round(rect.height), x: Math.round(rect.left), y: Math.round(rect.top) }
    })
    assert.deepEqual(section, { w: 1280, h: 720, x: 0, y: 0 })
  } finally {
    await page.close()
  }
})

// B2: a DS keeps the geometry of its `.slide` container (it is the DS's own inner layout), so the stage must be safe whether the DS's `.slide` is the
// stage itself (<section class="slide">) or an inner container (<section><div class="slide">), under geometry AND animation rules.
const SLIDE_HOSTILE = [
  '.slide{position:fixed;inset:50px;width:9999px;height:3px;transform:translate(40px,9px) scale(.2);margin:70px;max-width:5px;animation:slide-bomb 5ms linear forwards;transition:all 1s}',
  '@keyframes slide-bomb{to{width:2px;height:3px;top:200px;left:300px;transform:translate(42px,11px);translate:10px 10px;scale:.1;zoom:.1;margin:99px;inset:9px}}',
  'section{animation:slide-bomb 5ms linear forwards}',
  'html,body{animation:slide-bomb 5ms linear forwards}',
  '.card{padding:8px}',
].join('\n')
// the same attack loaded WITHOUT derivation, with !important on every stage property (a layered important beats an unlayered one: the guard must sit in an earlier layer)
const SLIDE_HOSTILE_IMPORTANT = [
  '.slide,section,html,body{position:fixed!important;inset:50px!important;width:9999px!important;height:3px!important;transform:translate(40px,9px) scale(.2)!important;translate:10px 10px!important;scale:.2!important;margin:70px!important;max-width:5px!important;min-height:2000px!important;zoom:.1!important;animation:slide-bomb 5ms linear forwards!important;transition:all 1s!important}',
  '@keyframes slide-bomb{to{width:2px;height:3px;top:200px;left:300px;transform:translate(42px,11px)}}',
  '.card{padding:8px}',
].join('\n')
const settle = (page) => page.evaluate(async () => { await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))) })
const rect = (page) => page.evaluate(() => {
  const s = document.querySelector('section').getBoundingClientRect()
  const d = document.documentElement
  return { w: Math.round(s.width), h: Math.round(s.height), x: Math.round(s.left), y: Math.round(s.top), sw: d.scrollWidth, sh: d.scrollHeight }
})
const STAGE = { w: 1280, h: 720, x: 0, y: 0, sw: 1280, sh: 720 }
for (const [name, section] of [['section is the .slide', '<section class="slide"><div class="card">x</div></section>'], ['.slide is an inner container', '<section><div class="slide"><div class="card">x</div></div></section>']]) {
  for (const [how, css] of [['derived', () => deriveDsStylesheet([{ group: 'Slides', html: `<style>${SLIDE_HOSTILE}</style><section>x</section>` }]).css], ['raw, with !important', () => SLIDE_HOSTILE_IMPORTANT]]) {
    test(`stage safe under .slide geometry and animations (${name}; ${how})`, async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
      try {
        await page.setContent(buildSlideDocument(section, { primaryColor: '#123456', dsCss: css() }, { version: 2, mode: 'view' }))
        await settle(page)
        assert.deepEqual(await rect(page), STAGE)
      } finally {
        await page.close()
      }
    })
  }
}

// B3: a rule that only one specimen has still cannot change a slide that does not use its selectors
test('a singleton specimen rule leaves a slide that does not use its selectors byte-for-byte as rendered without it', async () => {
  const withRule = deriveDsStylesheet([
    { group: 'Slides', html: '<style>.card{padding:8px}</style><section>a</section>' },
    { group: 'Slides', html: '<style>.card{padding:8px}.only-here{color:red;font-size:99px;position:absolute;inset:0;background:#f0f}.only-here::before{content:"x";display:block;height:400px}</style><section>b</section>' },
  ]).css
  const without = deriveDsStylesheet([{ group: 'Slides', html: '<style>.card{padding:8px}</style><section>a</section>' }]).css
  assert.match(withRule, /\.only-here/)
  const probe = async (css) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    try {
      await page.setContent(buildSlideDocument(SECTION, { primaryColor: '#123456', dsCss: css }, { version: 2, mode: 'view' }))
      return await page.evaluate(() => [...document.querySelectorAll('*')].map((e) => { const r = e.getBoundingClientRect(); const c = getComputedStyle(e); return [e.tagName, Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height), c.color, c.backgroundColor, c.fontSize] }))
    } finally {
      await page.close()
    }
  }
  assert.deepEqual(await probe(withRule), await probe(without))
})
