// The Chromium-backed SlideRenderHost (design-slides §3.1 Option A, §4.1, §6; spike S0).
//
// One lazily launched browser, at most `poolSize` (2) pages at a time, `queueMax` (16)
// waiting jobs and then a fast refusal, a 10 s budget per job, an idle close (5 min),
// relaunch after a crash with exponential backoff and a circuit breaker (3 crashes in
// 5 min turn rendering off for 10 min). Every job gets a FRESH context: service workers
// blocked, every request aborted, the document under the check-mode CSP (`default-src 'none'`:
// no page script, handler or javascript: URL runs, no fetch leaves). The checker is injected
// over CDP (Runtime.evaluate is not subject to the page CSP). The browser child gets a scrubbed env
// (no token, no DATABRICKS_*, no PG*) and the real sandbox stays ON.
//
// Where the browser comes from: on Apps (x86_64, no system Chromium) @sparticuz/chromium; locally
// and in CI Playwright's Chromium, else the installed Google Chrome. SLIDE_RENDER_BROWSER
// (sparticuz | playwright | chrome) forces one.
import { existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { buildSlideDocument, SLIDE_STAGE_H, SLIDE_STAGE_W } from '../../shared/slideDocument.ts'
import { dsBaselineOf, lintInPage, type LintReport } from '../../shared/slideLint/index.ts'
import { fitInPage, stampForFit, applyFitPatch, setsChartBox, type FitOptions, type FitResult } from '../../shared/slideFit/index.ts'
import { logger } from '../log.ts'
import { resolveSlideCharts } from './charts.ts'
import { RenderError, type RenderOptions, type RenderResult, type SlideRenderHost } from './host.ts'

// ---- the slice of Playwright the host uses (so tests can fake it) -------------------------------
export interface RouteLike {
  abort(code?: string): Promise<void> | void
}
export interface PageLike {
  setContent(html: string, opts?: { waitUntil?: 'load'; timeout?: number }): Promise<void>
  screenshot(opts?: { type?: 'png' }): Promise<Buffer>
}
export interface CdpLike {
  send(method: string, params?: Record<string, unknown>): Promise<any>
}
export interface ContextLike {
  route(glob: string, handler: (route: RouteLike) => unknown): Promise<void>
  newPage(): Promise<PageLike>
  newCDPSession(page: PageLike): Promise<CdpLike>
  close(): Promise<void>
}
export interface BrowserLike {
  newContext(opts: Record<string, unknown>): Promise<ContextLike>
  close(): Promise<void>
  isConnected(): boolean
  on(event: 'disconnected', cb: () => void): unknown
}
export interface LaunchConfig {
  headless: true
  chromiumSandbox: boolean
  env: Record<string, string>
  args: string[]
  timeout: number
}
export type Launcher = (cfg: LaunchConfig, env: Record<string, string | undefined>) => Promise<BrowserLike>

// ---- launch configuration -----------------------------------------------------------------------
// Only these survive into the browser. Anything else (tokens, DATABRICKS_*, PG*, keys) never reaches
// a process that renders model-written HTML. LD_LIBRARY_PATH is kept on purpose: sparticuz points it
// at the AL2023 libs it unpacks into /tmp.
const ENV_ALLOW = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LD_LIBRARY_PATH', 'FONTCONFIG_PATH', 'FONTCONFIG_FILE']

export function scrubbedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of ENV_ALLOW) {
    const v = env[k]
    if (typeof v === 'string') out[k] = v
  }
  return out
}

// sparticuz ships flags for running as root inside Lambda. The sandbox-off ones and the web-security-off
// ones have no place in a browser that renders untrusted markup.
const FORBIDDEN_ARGS = new Set([
  '--no-sandbox',
  '--no-zygote',
  '--single-process',
  '--disable-setuid-sandbox',
  '--disable-web-security',
  '--allow-running-insecure-content',
  '--disable-site-isolation-trials',
  '--ignore-certificate-errors',
])
export function sanitizeBrowserArgs(args: readonly string[]): string[] {
  return args.filter((a) => !FORBIDDEN_ARGS.has(a))
}

// /dev/shm is tiny on Apps; the rest keeps the page quiet and deterministic.
const BASE_ARGS = ['--disable-dev-shm-usage', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--no-first-run', '--disable-extensions']
const LAUNCH_TIMEOUT_MS = 30_000

export function buildLaunchConfig(o: { env: Record<string, string | undefined>; sandbox?: boolean; args?: readonly string[] }): LaunchConfig {
  return {
    headless: true,
    chromiumSandbox: o.sandbox !== false,
    env: scrubbedEnv(o.env),
    args: sanitizeBrowserArgs([...BASE_ARGS, ...(o.args || [])]),
    timeout: LAUNCH_TIMEOUT_MS,
  }
}

/** sparticuz unpacks to /tmp/{chromium,al2023,fonts}. A leftover from a run without the AL2023 libs is never re-extracted: wipe it. */
export function wipeStaleExtraction(tmp = tmpdir()): boolean {
  if (!existsSync(path.join(tmp, 'chromium')) || existsSync(path.join(tmp, 'al2023', 'lib'))) return false
  for (const d of ['chromium', 'al2023', 'fonts']) rmSync(path.join(tmp, d), { recursive: true, force: true })
  return true
}

// ---- the default launcher: sparticuz on Apps, Playwright/Chrome elsewhere ---------------------------
type Source = 'sparticuz' | 'playwright' | 'chrome'
function sourcesFor(env: Record<string, string | undefined>): Source[] {
  const forced = String(env.SLIDE_RENDER_BROWSER || '').toLowerCase()
  if (forced === 'sparticuz' || forced === 'playwright' || forced === 'chrome') return [forced]
  // DATABRICKS_APP_PORT exists only inside the Apps runtime
  return env.DATABRICKS_APP_PORT ? ['sparticuz'] : ['playwright', 'chrome']
}

export const defaultLauncher: Launcher = async (cfg, env) => {
  const { chromium } = await import('playwright-core')
  let lastErr: unknown = new Error('no browser source')
  for (const source of sourcesFor(env)) {
    try {
      if (source === 'sparticuz') {
        // sparticuz decides at import time whether it runs on an AL2023 image (and so unpacks its libs)
        if (!process.env.AWS_EXECUTION_ENV) process.env.AWS_EXECUTION_ENV = 'AWS_Lambda_nodejs22.x'
        wipeStaleExtraction()
        const sp = (await import('@sparticuz/chromium')).default
        const executablePath = await sp.executablePath()
        // sparticuz sets LD_LIBRARY_PATH on process.env while unpacking: pass it on to the child
        const childEnv = { ...cfg.env, ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}) }
        return (await chromium.launch({ ...cfg, env: childEnv, executablePath, args: sanitizeBrowserArgs([...cfg.args, ...sp.args]) })) as unknown as BrowserLike
      }
      return (await chromium.launch({ ...cfg, ...(source === 'chrome' ? { channel: 'chrome' } : {}) })) as unknown as BrowserLike
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr
}

// ---- the host -----------------------------------------------------------------------------------
export interface ChromiumHostOptions {
  /** Replaces the Playwright launch (tests). */
  launcher?: Launcher
  /** Environment the child env is scrubbed from; default process.env. */
  env?: Record<string, string | undefined>
  /** The real sandbox is on unless a caller explicitly opts out. */
  sandbox?: boolean
  poolSize?: number
  queueMax?: number
  jobTimeoutMs?: number
  idleCloseMs?: number
  backoffBaseMs?: number
  backoffMaxMs?: number
  breakerCrashes?: number
  breakerWindowMs?: number
  breakerOpenMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

interface BrowserRec {
  br: BrowserLike
  closing: boolean
  gone: Promise<never>
}
interface Waiter {
  resolve: () => void
  reject: (e: unknown) => void
  signal?: AbortSignal
  onAbort?: () => void
}

const CONTEXT_CLOSE_GUARD_MS = 2_000
const firstLine = (e: unknown) => String((e as { message?: unknown })?.message ?? e).split('\n')[0]!.slice(0, 200)

/** A promise that rejects `aborted` when the signal fires, and a `dispose` that detaches the listener (call it on EVERY exit so a reused signal keeps nothing). */
function abortRace(signal?: AbortSignal): { promise: Promise<never>; dispose: () => void } {
  if (!signal) return { promise: never<never>(), dispose: () => {} }
  let onAbort: (() => void) | null = null
  const promise = new Promise<never>((_, rej) => {
    if (signal.aborted) return rej(new RenderError('aborted'))
    onAbort = () => rej(new RenderError('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  promise.catch(() => {})
  return { promise, dispose: () => { if (onAbort) signal.removeEventListener('abort', onAbort); onAbort = null } }
}
const never = <T>() => new Promise<T>(() => {})

/** Fit passes in one job: the first sizes the text and the chart boxes, the second re-measures the real redraw of a section whose chart boxes the first set. */
const MAX_FIT_PASSES = 2

/**
 * The fit of one slide inside the job's page (design-deck-generation §5.2). The html is stamped, painted, fitted in the page and the patch merged into it. When the fit set
 * a chart box (`data-h`) the in-page measurement only approximated the redraw (nothing in the page can redraw an svg), so the FITTED section is painted again, through the
 * real chart renderer, and the fit runs once more on it: what the final lint sees is the real redraw. If the passes run out with a chart box still being set, the page is
 * repainted from the section as it will be saved and the lint reads that. The page is always left painted as the returned section renders.
 */
async function fitLoop(html: string, fitOpts: FitOptions, paint: (src: string) => Promise<void>, evaluator: { evaluate<T>(e: string): Promise<T> }): Promise<{ fit: FitResult; html: string | undefined }> {
  let cur = html
  let acc: FitResult | null = null
  let changed = false
  let settled = false
  for (let pass = 0; pass < MAX_FIT_PASSES && !settled; pass++) {
    const stamped = stampForFit(cur)
    await paint(stamped)
    const r = await fitInPage(evaluator, fitOpts)
    settled = !setsChartBox(r.patch)
    let merged: FitResult = r
    if (acc) {
      const scale = Math.round(acc.scale * r.scale * 1000) / 1000
      const outcome: FitResult['outcome'] = r.outcome === 'over_capacity' ? 'over_capacity' : changed || r.patch.length ? 'fitted' : 'clean'
      merged = { scale, outcome, steps: acc.steps + r.steps, before: acc.before, after: r.after, patch: r.patch.length ? r.patch : acc.patch }
    }
    cur = applyFitPatch(stamped, r.patch.length ? merged : { ...r, patch: [] })
    if (r.patch.length) changed = true
    acc = merged
  }
  if (!settled) await paint(cur)
  return { fit: acc as FitResult, html: changed ? cur : undefined }
}

export function createChromiumHost(o: ChromiumHostOptions = {}): SlideRenderHost {
  const env = o.env ?? process.env
  const launcher = o.launcher ?? defaultLauncher
  const poolSize = o.poolSize ?? 2
  const queueMax = o.queueMax ?? 16
  const jobTimeoutMs = o.jobTimeoutMs ?? 10_000
  const idleCloseMs = o.idleCloseMs ?? 5 * 60_000
  const backoffBase = o.backoffBaseMs ?? 250
  const backoffMax = o.backoffMaxMs ?? 5_000
  const breakerCrashes = o.breakerCrashes ?? 3
  const breakerWindow = o.breakerWindowMs ?? 5 * 60_000
  const breakerOpen = o.breakerOpenMs ?? 10 * 60_000
  const now = o.now ?? Date.now
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))

  let closed = false
  let rec: BrowserRec | null = null
  let launching: Promise<BrowserRec> | null = null
  let running = 0
  const waiting: Waiter[] = []
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  // crash and launch-failure timestamps inside the breaker window; the backoff exponent is their count
  let crashes: number[] = []
  let openUntil = 0
  let nextLaunchAt = 0
  let lastWasLaunchFailure = false

  const recentCrashes = () => {
    const t = now()
    crashes = crashes.filter((c) => t - c < breakerWindow)
    return crashes.length
  }
  const noteCrash = (launchFailure: boolean) => {
    crashes.push(now())
    const n = recentCrashes()
    lastWasLaunchFailure = launchFailure
    nextLaunchAt = now() + Math.min(backoffBase * 2 ** Math.max(0, n - 1), backoffMax)
    if (n >= breakerCrashes) openUntil = now() + breakerOpen
  }
  // true while the breaker refuses work; reaching the end of the open window half-opens it with a clean slate
  const breakerIsOpen = () => {
    if (!openUntil) return false
    if (now() < openUntil) return true
    openUntil = 0
    crashes = []
    nextLaunchAt = 0
    return false
  }

  const clearIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = null
  }
  const armIdle = () => {
    clearIdle()
    if (closed || !rec || running > 0 || waiting.length > 0) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (running === 0 && waiting.length === 0) void shutBrowser()
    }, idleCloseMs)
    idleTimer.unref?.()
  }

  /** Closes the browser on purpose (idle, stuck context, host close): never a crash. */
  async function shutBrowser(): Promise<void> {
    const r = rec
    rec = null
    if (!r) return
    r.closing = true
    await r.br.close().catch(() => {})
  }

  async function launch(): Promise<BrowserRec> {
    const cfg = buildLaunchConfig({ env, sandbox: o.sandbox })
    let br: BrowserLike
    try {
      br = await launcher(cfg, env)
    } catch (e) {
      noteCrash(true)
      // the cause of a launch failure is about the environment (a library, the sandbox), never about a slide
      logger.warn(`slide_render_unavailable: ${firstLine(e)}`)
      const err = new RenderError('renderer_unavailable', `renderer cannot launch: ${firstLine(e)}`)
      ;(err as { cause?: unknown }).cause = e
      throw err
    }
    let rejectGone!: (e: unknown) => void
    const gone = new Promise<never>((_, rej) => (rejectGone = rej))
    gone.catch(() => {})
    const r: BrowserRec = { br, closing: false, gone }
    br.on('disconnected', () => {
      if (r.closing) return
      r.closing = true
      if (rec === r) rec = null
      noteCrash(false)
      logger.warn(`slide_render_crash: browser disconnected (${recentCrashes()} in the last ${Math.round(breakerWindow / 60_000)} min${openUntil ? '; breaker open' : ''})`)
      rejectGone(new RenderError('crashed', 'the render browser died'))
    })
    return r
  }

  async function getBrowser(signal?: AbortSignal): Promise<BrowserRec> {
    if (closed) throw new RenderError('closed')
    if (breakerIsOpen()) throw new RenderError('breaker_open', 'too many renderer crashes; rendering is off for a while')
    if (rec && rec.br.isConnected()) return rec
    if (!launching) {
      const wait = nextLaunchAt - now()
      if (wait > 0 && lastWasLaunchFailure) throw new RenderError('renderer_unavailable', 'renderer is backing off after a failed launch')
      launching = (async () => {
        if (wait > 0) await sleep(wait)
        const r = await launch()
        rec = r
        return r
      })().finally(() => {
        launching = null
      })
      launching.catch(() => {})
    }
    const pending = launching as Promise<BrowserRec>
    const a = abortRace(signal)
    try {
      return await Promise.race([pending, a.promise])
    } finally {
      a.dispose()
    }
  }

  /** The ONE exit of a queued waiter (dequeued, aborted, host closed): leaves the queue, detaches its signal listener, then resolves or rejects. */
  function settleWaiter(w: Waiter, err?: RenderError) {
    const i = waiting.indexOf(w)
    if (i >= 0) waiting.splice(i, 1)
    if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort)
    w.onAbort = undefined
    if (err) w.reject(err)
    else w.resolve()
  }

  function acquire(signal?: AbortSignal): Promise<void> {
    if (running < poolSize && waiting.length === 0) {
      running++
      return Promise.resolve()
    }
    // refused before any waiter or listener exists: nothing to clean up
    if (waiting.length >= queueMax) return Promise.reject(new RenderError('queue_full', 'the render queue is full'))
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(new RenderError('aborted'))
      const w: Waiter = { resolve, reject, signal }
      if (signal) {
        w.onAbort = () => settleWaiter(w, new RenderError('aborted'))
        signal.addEventListener('abort', w.onAbort, { once: true })
      }
      waiting.push(w)
    })
  }
  function release() {
    running--
    while (running < poolSize && waiting.length > 0) {
      const w = waiting[0]!
      running++
      settleWaiter(w)
    }
    armIdle()
  }

  async function job(html: string, opts: RenderOptions, r: BrowserRec): Promise<RenderResult> {
    const t0 = performance.now()
    let blocked = 0
    let ctx: ContextLike | null = null
    const charted: { v: Awaited<ReturnType<typeof resolveSlideCharts>> | null } = { v: null }
    const work = (async () => {
      ctx = await r.br.newContext({
        viewport: { width: SLIDE_STAGE_W, height: SLIDE_STAGE_H },
        deviceScaleFactor: 1,
        // JS stays ON for the checker (axe-core needs timers; with scripting disabled `axe.run` never settles, found
        // while building R1, S0 only tried a synchronous evaluate). The slide's own scripts and handlers are
        // blocked by the check-mode CSP (`default-src 'none'` has no script-src), proven in chromiumHost.real.test.ts.
        serviceWorkers: 'block',
        acceptDownloads: false,
      })
      // Offline: whatever the slide asks for (CSP already forbids it) is refused at the context.
      await ctx.route('**/*', async (route) => {
        blocked++
        await route.abort()
      })
      const page = await ctx.newPage()
      let cdp: CdpLike | null = null
      const evaluator = {
        evaluate: async <T>(expression: string): Promise<T> => {
          const res = await (cdp as CdpLike).send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
          if (res?.exceptionDetails) throw new Error(`page evaluate failed: ${firstLine(res.exceptionDetails.exception?.description || res.exceptionDetails.text)}`)
          return res?.result?.value as T
        },
      }
      // One paint: the chart figures are drawn on the server first (no page script, offline; `charted` says how many stay empty), then the document is built and the
      // fonts settle. A figure box (`data-h`) is read by the real chart renderer here, so a repaint of a fitted section is the true redraw.
      const paint = async (src: string) => {
        charted.v = await resolveSlideCharts(src, opts.template as never, { locale: opts.locale })
        await page.setContent(buildSlideDocument(charted.v.html, opts.template ?? null, { version: opts.version ?? 1, mode: 'check' }), { waitUntil: 'load' })
        cdp ??= await (ctx as ContextLike).newCDPSession(page)
        await evaluator.evaluate('document.fonts.ready.then(function(){return true})')
      }
      let fit: FitResult | undefined
      let fittedHtml: string | undefined
      const fitOpts = opts.fit && typeof opts.fit === 'object' ? opts.fit : null
      let painted = false
      if (fitOpts) {
        try {
          const done = await fitLoop(html, { dsFloorPx: dsBaselineOf(opts.template as never).floorPx, ...fitOpts }, paint, evaluator) // the DS's own smallest text bounds the floor lift (D-T2)
          fit = done.fit
          fittedHtml = done.html
          painted = true
        } catch {
          // a fit that cannot run never costs the slide its review: the plain render follows (a browser that died fails that one too, and says so). Nothing of the error is logged.
          logger.warn('slide_render_fit_failed')
        }
      }
      if (!painted) await paint(html)
      const lint: LintReport = await lintInPage(evaluator, { dsFontFamilies: [], ...opts.lint })
      const png = opts.png === false ? undefined : await page.screenshot({ type: 'png' })
      return { lint, png, fit, fittedHtml }
    })()
    work.catch(() => {})

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new RenderError('timeout', `render exceeded ${jobTimeoutMs} ms`)), jobTimeoutMs)
    })
    const abort = abortRace(opts.signal)
    try {
      const { lint, png, fit, fittedHtml } = await Promise.race([work, timeout, abort.promise, r.gone])
      const result: RenderResult = { lint, ...(charted.v && charted.v.figures ? { charts: { figures: charted.v.figures, unrendered: charted.v.unrendered } } : {}), metrics: { queuedMs: 0, renderMs: Math.round((performance.now() - t0) * 10) / 10, requestsBlocked: blocked } }
      if (png) result.png = png
      if (fit) result.fit = fit
      if (fittedHtml !== undefined) result.html = fittedHtml
      return result
    } catch (e) {
      if (e instanceof RenderError) throw e
      // a dead browser surfaces as a protocol error a tick before its `disconnected` event
      await new Promise((res) => setTimeout(res, 0))
      if (r.closing || !r.br.isConnected()) throw new RenderError('crashed', 'the render browser died')
      throw new RenderError('render_failed', `render failed: ${firstLine(e)}`)
    } finally {
      clearTimeout(timer)
      abort.dispose()
      const c = ctx as ContextLike | null
      if (c) {
        const stuck = Symbol('stuck')
        let guardTimer: ReturnType<typeof setTimeout> | undefined
        const guard = new Promise<typeof stuck>((res) => {
          guardTimer = setTimeout(() => res(stuck), CONTEXT_CLOSE_GUARD_MS)
          guardTimer.unref?.()
        })
        const out = await Promise.race([c.close().then(() => null, () => null), guard])
        clearTimeout(guardTimer)
        // a context that will not close is a wedged browser: recycle it (not a crash)
        if (out === stuck && rec === r) await shutBrowser()
      }
    }
  }

  return {
    async available() {
      try {
        if (closed || breakerIsOpen()) return false
        await getBrowser()
        return true
      } catch {
        return false
      }
    },

    async render(html, opts = {}) {
      if (closed) throw new RenderError('closed')
      if (breakerIsOpen()) throw new RenderError('breaker_open', 'too many renderer crashes; rendering is off for a while')
      if (opts.signal?.aborted) throw new RenderError('aborted')
      const q0 = performance.now()
      await acquire(opts.signal)
      clearIdle()
      try {
        const r = await getBrowser(opts.signal)
        const queuedMs = Math.round((performance.now() - q0) * 10) / 10
        const res = await job(html, opts, r)
        res.metrics.queuedMs = queuedMs
        return res
      } finally {
        release()
      }
    },

    async close() {
      if (closed) return
      closed = true
      clearIdle()
      for (const w of [...waiting]) settleWaiter(w, new RenderError('closed'))
      const l = launching
      if (l) await l.then(() => {}, () => {})
      await shutBrowser()
    },
  }
}
