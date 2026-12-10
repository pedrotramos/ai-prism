#!/usr/bin/env node
// Latency and memory of the slide render host on 20 synthetic slides (title, bullets, table, SVG chart).
//   node scripts/slide-render-bench.mjs [--runs 3] [--sandbox off]
// Prints one JSON object: per-slide p50/p95 (ms, wall time of host.render with PNG, sequential and
// 2-way parallel) and the memory of the browser processes this script started (RSS sum and, on
// Linux, PSS sum, read from the process tree of THIS pid, so nothing else is touched).
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createChromiumHost } from '../server/slideRender/chromiumHost.ts'

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d }
const RUNS = Number(arg('runs', 3))
const sandbox = arg('sandbox', 'on') !== 'off'

function slide(i) {
  const k = i % 4
  const css = 'font-family:sans-serif;padding:60px;box-sizing:border-box'
  if (k === 0) return `<section style="${css}"><h1 style="font-size:56px;margin:0">Slide ${i}: quarterly results</h1><p style="font-size:28px">Revenue grew 18% with a stable margin</p></section>`
  if (k === 1) return `<section style="${css}"><h2 style="font-size:40px">Key points ${i}</h2><ul>${[1, 2, 3, 4, 5].map((n) => `<li style="font-size:24px;margin:10px 0">Item ${n} with longer descriptive text to exercise wrapping ${i}</li>`).join('')}</ul></section>`
  if (k === 2) return `<section style="${css}"><h2 style="font-size:40px">Table ${i}</h2><table style="border-collapse:collapse">${[1, 2, 3, 4, 5, 6].map((r) => `<tr>${[1, 2, 3, 4].map((c) => `<td style="border:1px solid #999;padding:8px 24px;font-size:22px">R${r}C${c} ${r * c * i}</td>`).join('')}</tr>`).join('')}</table></section>`
  return `<section style="${css}"><h2 style="font-size:40px">Chart ${i}</h2><svg width="900" height="360">${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `<rect x="${n * 100}" y="${340 - n * 35 - i}" width="60" height="${n * 35 + i}" fill="#1b5e8c"/>`).join('')}</svg></section>`
}

const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] }

// descendants of this process, from one `ps` snapshot
function descendants() {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number))
  const kids = new Map()
  for (const [pid, ppid, rss] of rows) (kids.get(ppid) || kids.set(ppid, []).get(ppid)).push({ pid, rss })
  const out = []
  const walk = (p) => { for (const k of kids.get(p) || []) { out.push(k); walk(k.pid) } }
  walk(process.pid)
  return out
}
function memory() {
  const d = descendants()
  const m = { processes: d.length, rssSumMB: Math.round(d.reduce((a, k) => a + k.rss, 0) / 1024) }
  if (process.platform === 'linux') {
    let pss = 0
    for (const k of d) { try { pss += Number(/Pss:\s+(\d+)/.exec(readFileSync(`/proc/${k.pid}/smaps_rollup`, 'utf8'))?.[1] || 0) } catch {} }
    m.pssSumMB = Math.round(pss / 1024)
  }
  return m
}

const host = createChromiumHost({ sandbox })
const out = { sandbox, runs: RUNS, slides: 20 }
try {
  if (!(await host.available())) throw new Error('renderer unavailable')
  const slides = Array.from({ length: 20 }, (_, i) => slide(i))
  await host.render(slides[0]) // warm: first page pays the context/axe setup
  const seq = []
  for (let r = 0; r < RUNS; r++) for (const s of slides) { const t = performance.now(); await host.render(s); seq.push(performance.now() - t) }
  out.sequential = { p50: Math.round(pct(seq, 50)), p95: Math.round(pct(seq, 95)), max: Math.round(Math.max(...seq)) }
  const par = []
  for (let r = 0; r < RUNS; r++) {
    for (let i = 0; i < slides.length; i += 2) {
      await Promise.all(slides.slice(i, i + 2).map(async (s) => { const t = performance.now(); await host.render(s); par.push(performance.now() - t) }))
    }
  }
  out.pool2 = { p50: Math.round(pct(par, 50)), p95: Math.round(pct(par, 95)), max: Math.round(Math.max(...par)) }
  // memory while 2 pages are live (the pool is at capacity)
  const hold = Promise.all([host.render(slides[1]), host.render(slides[3])])
  await new Promise((r) => setTimeout(r, 30))
  out.memory = memory()
  await hold
  out.memoryIdle = memory()
} catch (e) {
  out.error = String(e?.message || e).slice(0, 300)
  process.exitCode = 1
} finally {
  await host.close()
}
console.log(JSON.stringify(out, null, 1))
