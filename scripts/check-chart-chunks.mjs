#!/usr/bin/env node
// The chart chunk gate (design-charts.md §R.8 CH2): after `npm run build:client`, every chunk the charts load (the lazy ChartView, the ECharts core
// chunk it shares, each family) must be <= 250 KB gzip, and the initial bundle must not be larger than it was before
// ECharts (INITIAL_BASELINE_GZ, measured on the entry chunk of df4127d8). Sizes come from client/dist/.vite/manifest.json (vite `build.manifest`).
//   node scripts/check-chart-chunks.mjs [distDir]
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import path from 'node:path'

export const CHUNK_LIMIT_GZ = 250 * 1024
export const INITIAL_BASELINE_GZ = 706_560 // 690.0 KB: the main entry chunk at df4127d8, before charts moved to ECharts (Recharts was inside it)
const CHART_SRC = /(?:components\/blocks\/ChartView\.tsx|shared\/chart\/family\/[a-z]+\.ts)$/

/** The chart chunks and the entry chunk of a manifest, each with its gzip size (bytes). */
export function chunkSizes(dist, manifest = JSON.parse(readFileSync(path.join(dist, '.vite/manifest.json'), 'utf8'))) {
  const gz = (file) => gzipSync(readFileSync(path.join(dist, file)), { level: 9 }).length
  const entry = Object.values(manifest).find((c) => c.isEntry)
  const chart = new Map()
  const visit = (key, why) => {
    const c = manifest[key]
    if (!c || c.isEntry || chart.has(c.file)) return
    chart.set(c.file, { file: c.file, src: c.src ?? key, why, gz: gz(c.file) })
    for (const i of c.imports ?? []) visit(i, `shared by ${why}`)
  }
  for (const [key, c] of Object.entries(manifest)) if (c.src && CHART_SRC.test(c.src)) visit(key, c.src.replace(/^.*\/(?=[^/]+$)/, ''))
  return { entry: entry ? { file: entry.file, gz: gz(entry.file) } : null, chart: [...chart.values()].sort((a, b) => b.gz - a.gz) }
}

/** Prints the report and returns the number of failures (0 = the gate passes). */
export function evaluate({ entry, chart }) {
  const kb = (n) => `${(n / 1024).toFixed(1)} KB`
  let bad = 0
  console.log(`initial bundle ${entry?.file}: ${kb(entry?.gz ?? 0)} gzip (baseline ${kb(INITIAL_BASELINE_GZ)})`)
  const entryBad = !entry || entry.gz > INITIAL_BASELINE_GZ
  if (entryBad) (console.log('  FAIL: the initial bundle grew'), bad++)
  let chartBad = 0
  for (const c of chart) {
    const over = c.gz > CHUNK_LIMIT_GZ
    if (over) (bad++, chartBad++)
    console.log(`${over ? 'FAIL' : 'ok  '} ${kb(c.gz).padStart(9)}  ${c.file}  (${c.why})`)
  }
  console.log(bad ? `\n${entryBad ? `the initial bundle is over its baseline (${kb(INITIAL_BASELINE_GZ)} gzip)` : ''}${entryBad && chartBad ? '; ' : ''}${chartBad ? `${chartBad} chart chunk(s) over ${kb(CHUNK_LIMIT_GZ)} gzip` : ''}.` : `\nall ${chart.length} chart chunks <= ${kb(CHUNK_LIMIT_GZ)} gzip; the initial bundle did not grow.`)
  return bad
}

function main() {
  process.exit(evaluate(chunkSizes(process.argv[2] ?? 'client/dist')) ? 1 : 0)
}
if (import.meta.url === `file://${process.argv[1]}`) main()
