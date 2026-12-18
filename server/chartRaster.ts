// A chart as a PNG, on the server (design-charts §R.8 row CH8): the .xlsx cannot draw box, treemap, sankey, funnel, bullet or dumbbell natively, so
// the sheet carries the table plus this picture. The picture is the same SVG the deck uses (ECharts' SSR renderer, sanitized, self-contained),
// drawn by @resvg/resvg-wasm: WebAssembly, no native addon, no browser, no network, no system fonts. Text is drawn with the one bundled OFL font
// (shared/chart/fonts, with its NOTICE); colours are the theme's resolved tokens (the design system's, never a fixed palette).
//
// Where the assets are (the same idea as the geo data, server/routes/geo.ts): from source the wasm is in node_modules and the fonts in
// shared/chart/fonts; deployed, the build copies the wasm next to the bundle (server-dist/resvg_bg.wasm, scripts/build-appkit.mjs) and the fonts
// sit in shared/chart/fonts next to server-dist, because the app deploys with source_code_path ./ and ships no node_modules.
//
// Everything fails soft: no assets, an SVG that cannot be drawn, or a PNG over the cap is `null`, and the export keeps the table with a note.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { initWasm, Resvg } from '@resvg/resvg-wasm'
import { renderChartSvg } from '../shared/chart/svg.ts'
import { DEFAULT_CHART_STRINGS } from '../shared/chart/describe.ts'
import type { ChartTheme } from '../shared/chart/theme.ts'
import type { ChartSpec } from '../shared/chartSpec.ts'
import { logger } from './log.ts'

/** A picture larger than this is not embedded: the sheet keeps the table and says the chart is not drawn (a 1280x640 chart is about 60-150 KB). */
export const MAX_CHART_PNG_BYTES = 1_500_000
export const WASM_NAME = 'resvg_bg.wasm'
/** the family the bundled files declare; every chart's text falls back to it, whatever the theme asked for */
const DEFAULT_FAMILY = 'IBM Plex Sans'

export interface RasterAssets {
  wasm: string
  fonts: string[]
}
export interface ResolveOptions {
  /** look for the wasm in node_modules too (source runs); false mimics a deploy folder */
  nodeModules?: boolean
  cwd?: string
}

function baseDir(): string {
  // bundled CJS (server-dist/index.cjs, legacy.cjs): __dirname is server-dist/; ESM (source, AppKit chunks): this file's URL
  if (typeof __dirname !== 'undefined') return __dirname
  return path.dirname(fileURLToPath(import.meta.url))
}

const fontsIn = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.ttf')).sort().map((f) => path.join(dir, f))
  } catch {
    return []
  }
}

/** The wasm and the font files, or null when either is missing (the caller then keeps the table). */
export function resolveRasterAssets(base: string = baseDir(), opts: ResolveOptions = {}): RasterAssets | null {
  const cwd = opts.cwd ?? process.cwd()
  const wasmCandidates = [path.join(base, WASM_NAME), path.join(base, '..', 'server-dist', WASM_NAME), path.join(cwd, 'server-dist', WASM_NAME)]
  if (opts.nodeModules !== false) {
    try {
      wasmCandidates.push(createRequire(path.join(base, 'x.js')).resolve('@resvg/resvg-wasm/index_bg.wasm'))
    } catch {
      /* not installed: the other candidates */
    }
  }
  const fontDirs = [path.join(base, '..', 'shared', 'chart', 'fonts'), path.join(base, '..', '..', 'shared', 'chart', 'fonts'), path.join(cwd, 'shared', 'chart', 'fonts')]
  const wasm = wasmCandidates.find((f) => existsSync(f))
  const fonts = fontDirs.map(fontsIn).find((l) => l.length) ?? []
  return wasm && fonts.length ? { wasm, fonts } : null
}

let wasmReady: Promise<boolean> | null = null
let assets: RasterAssets | null = null
let fontBuffers: Uint8Array[] | null = null

function ready(): Promise<boolean> {
  if (!wasmReady) {
    wasmReady = (async () => {
      try {
        assets = resolveRasterAssets()
        if (!assets) {
          logger.error('chartRaster: the resvg wasm or the bundled font was not found; charts Excel cannot draw stay a table')
          return false
        }
        await initWasm(readFileSync(assets.wasm))
        fontBuffers = assets.fonts.map((f) => new Uint8Array(readFileSync(f)))
        return true
      } catch (e) {
        logger.error(`chartRaster: cannot start the rasterizer (${(e as Error).message})`)
        wasmReady = null // a later call may try again (a transient read error), never a crash
        return false
      }
    })()
  }
  return wasmReady
}

export interface SvgRaster {
  png: Buffer
  width: number
  height: number
  pixels: Uint8Array
}

/** An SVG string as a PNG. `fontFiles` replaces the bundled fonts (tests prove the ink comes from them); no system font is ever read. */
export async function rasterizeSvg(svg: string, opts: { scale?: number; fontFiles?: string[]; background?: string } = {}): Promise<SvgRaster> {
  if (!(await ready())) throw new Error('rasterizer unavailable')
  const buffers = opts.fontFiles ? opts.fontFiles.map((f) => new Uint8Array(readFileSync(f))) : (fontBuffers as Uint8Array[])
  const scale = Math.min(4, Math.max(0.25, opts.scale ?? 2))
  const r = new Resvg(svg, {
    fitTo: { mode: 'zoom', value: scale },
    ...(opts.background ? { background: opts.background } : {}),
    font: { fontBuffers: buffers, loadSystemFonts: false, defaultFontFamily: DEFAULT_FAMILY },
  })
  const img = r.render()
  try {
    return { png: Buffer.from(img.asPng()), width: img.width, height: img.height, pixels: img.pixels }
  } finally {
    img.free()
    r.free()
  }
}

export interface RasterOptions {
  theme: ChartTheme
  locale: string
  /** the chart's size in CSS pixels, before `scale` (default 640x320: the box of 8 columns by 15 rows on the sheet) */
  width?: number
  height?: number
  /** pixel density of the PNG (default 2: sharp on a retina screen and when printed) */
  scale?: number
  /** default MAX_CHART_PNG_BYTES, or AI_PRISM_CHART_PNG_MAX_BYTES */
  maxBytes?: number
  /** also return the RGBA pixels (tests) */
  withPixels?: boolean
}
export interface ChartRaster {
  png: Buffer
  /** pixels of the PNG */
  width: number
  height: number
  pixels?: Uint8Array
}

const capFromEnv = (): number => {
  const n = Number(process.env.AI_PRISM_CHART_PNG_MAX_BYTES)
  return Number.isFinite(n) && n > 0 ? n : MAX_CHART_PNG_BYTES
}

/**
 * A chart spec as a PNG, or null when it cannot be had: no assets, the spec does not render, or the picture is over the cap even at 1x.
 * The caller keeps the table in every null case.
 */
export async function rasterizeChart(spec: ChartSpec, opts: RasterOptions): Promise<ChartRaster | null> {
  try {
    const width = Math.round(Math.min(2000, Math.max(120, opts.width ?? 640)))
    const height = Math.round(Math.min(2000, Math.max(120, opts.height ?? 320)))
    const svg = renderChartSvg(spec, { theme: opts.theme, width, height, locale: opts.locale, mode: 'static', reducedMotion: true, strings: DEFAULT_CHART_STRINGS })
    if (!svg) return null
    const cap = opts.maxBytes ?? capFromEnv()
    for (const scale of [...new Set([opts.scale ?? 2, 1])].filter((s) => s <= (opts.scale ?? 2))) {
      // an opaque surface: the picture sits on a white sheet or a dark one, and its text must read on both
      const r = await rasterizeSvg(svg, { scale, background: opts.theme.surface })
      if (r.png.length <= cap) return { png: r.png, width: r.width, height: r.height, ...(opts.withPixels ? { pixels: r.pixels } : {}) }
    }
    return null
  } catch (e) {
    logger.error(`chartRaster: ${(e as Error).message}`)
    return null
  }
}
