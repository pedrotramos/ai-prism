// The slide render host (design-slides §3.1 Option A, §4.1 "Render host", §6): pool, queue,
// timeout, crash relaunch with backoff, circuit breaker, offline context, scrubbed child env,
// sandbox on. The browser is a fake (no Chromium here); chromiumHost.real.test.ts drives a real one.
//
//   node --test server/slideRender/chromiumHost.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createChromiumHost, scrubbedEnv, buildLaunchConfig, sanitizeBrowserArgs } from './chromiumHost.ts'
import { setLogWriter } from '../log.ts'
import { RenderError, visualReviewMode, isUnavailable } from './host.ts'

const REPORT = {
  v: 1,
  stage: { w: 1280, h: 720 },
  findings: [{ rule: 'text_overflow', severity: 'error', path: 'section>h1', box: { x: 0, y: 0, w: 1, h: 1 }, detail: {} }],
  metrics: { textElements: 1, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 },
  contrastIncomplete: 0,
  ms: 3,
  work: 5,
}
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

/** A controllable fake of the slice of Playwright the host uses. */
function fakeWorld(over: { launchError?: Error } = {}) {
  const w: any = {
    launches: [] as any[],
    browsers: [] as any[],
    contextOpts: [] as any[],
    docs: [] as string[],
    routes: [] as Array<(r: any) => unknown>,
    open: 0,
    maxOpen: 0,
    contextsClosed: 0,
    browsersClosed: 0,
    gate: null as null | Promise<void>, // setContent waits on it
    hang: false, // setContent never resolves
    delayMs: 0,
    launchError: over.launchError || null,
  }
  w.launcher = async (cfg: any) => {
    w.launches.push(cfg)
    if (w.launchError) throw w.launchError
    const handlers: Record<string, Array<() => void>> = {}
    let connected = true
    const browser: any = {
      isConnected: () => connected,
      on: (ev: string, cb: () => void) => void (handlers[ev] ||= []).push(cb),
      close: async () => {
        w.browsersClosed++
        connected = false
        // Playwright emits `disconnected` on a deliberate close too: the host must not count it as a crash
        for (const cb of handlers.disconnected || []) cb()
      },
      crash: () => {
        connected = false
        for (const cb of handlers.disconnected || []) cb()
      },
      newContext: async (opts: any) => {
        w.contextOpts.push(opts)
        w.open++
        w.maxOpen = Math.max(w.maxOpen, w.open)
        let closed = false
        const ctx: any = {
          route: async (_g: string, h: (r: any) => unknown) => void w.routes.push(h),
          newPage: async () => ({
            setContent: async (html: string) => {
              w.docs.push(html)
              if (w.hang) await new Promise(() => {})
              if (w.gate) await w.gate
              if (w.delayMs) await new Promise((r) => setTimeout(r, w.delayMs))
            },
            screenshot: async () => PNG,
            context: () => ctx,
          }),
          newCDPSession: async () => ({
            send: async (_m: string, p: { expression: string }) => {
              if (p.expression.includes('typeof window.axe')) return { result: { value: true } }
              if (p.expression.includes('document.fonts')) return { result: { value: true } }
              if (w.failFit && p.expression.includes('"mode":')) return { exceptionDetails: { text: 'ZZ-SECRET-SLIDE-TEXT boom' } }
              return { result: { value: REPORT } }
            },
            detach: async () => {},
          }),
          close: async () => {
            if (closed) return
            closed = true
            w.open--
            w.contextsClosed++
          },
        }
        return ctx
      },
    }
    w.browsers.push(browser)
    return browser
  }
  return w
}

function clock(start = 1_000_000) {
  const c = { t: start, sleeps: [] as number[] }
  return {
    c,
    now: () => c.t,
    sleep: async (ms: number) => {
      c.sleeps.push(ms)
      c.t += ms
    },
  }
}

function host(w: any, over: Record<string, unknown> = {}) {
  const k = clock()
  const h = createChromiumHost({ launcher: w.launcher, env: {}, now: k.now, sleep: k.sleep, backoffBaseMs: 100, backoffMaxMs: 1000, ...over })
  return { h, k }
}
const rejects = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: any) => e instanceof RenderError && e.code === code, `expected RenderError ${code}`)
}

test('visualReviewMode: off|check|full, default and junk are off', () => {
  assert.equal(visualReviewMode({}), 'off')
  assert.equal(visualReviewMode({ DECK_VISUAL_REVIEW: 'check' }), 'check')
  assert.equal(visualReviewMode({ DECK_VISUAL_REVIEW: 'FULL' }), 'full')
  assert.equal(visualReviewMode({ DECK_VISUAL_REVIEW: 'banana' }), 'off')
})

test('lazy: building the host launches nothing; the first render launches once', async () => {
  const w = fakeWorld()
  const { h } = host(w)
  assert.equal(w.launches.length, 0)
  const r = await h.render('<section><h1>Hi</h1></section>')
  assert.equal(w.launches.length, 1)
  await h.render('<section><h1>Again</h1></section>')
  assert.equal(w.launches.length, 1, 'the browser is reused')
  assert.deepEqual(r.png, PNG)
  assert.equal(r.lint.v, 1)
  assert.equal(r.lint.findings[0]!.rule, 'text_overflow')
  assert.ok(r.metrics.renderMs >= 0 && r.metrics.queuedMs >= 0)
  await h.close()
})

test('render: png can be skipped (check mode needs only the lint report)', async () => {
  const w = fakeWorld()
  const { h } = host(w)
  const r = await h.render('<section>x</section>', { png: false })
  assert.equal(r.png, undefined)
  assert.ok(r.lint)
  await h.close()
})

test('offline: service workers blocked, every request aborted, the doc carries the check-mode CSP', async () => {
  const w = fakeWorld()
  const { h } = host(w)
  const r = await h.render('<section><img src="https://example.invalid/x.png"></section>')
  const o = w.contextOpts[0]
  assert.notEqual(o.javaScriptEnabled, false, 'the checker (axe) needs page JS; the CSP is what blocks the slide scripts')
  assert.equal(o.serviceWorkers, 'block')
  assert.deepEqual(o.viewport, { width: 1280, height: 720 })
  assert.match(w.docs[0], /Content-Security-Policy[^>]*default-src 'none'/)
  assert.equal(w.routes.length, 1)
  const calls: string[] = []
  const route = { abort: async () => void calls.push('abort'), continue: async () => void calls.push('continue'), fallback: async () => void calls.push('fallback') }
  await w.routes[0]({ ...route, request: () => ({ url: () => 'https://example.invalid/x.png' }) })
  await w.routes[0]({ ...route, request: () => ({ url: () => 'http://127.0.0.1:1/y' }) })
  assert.deepEqual(calls, ['abort', 'abort'], 'nothing is ever continued')
  assert.equal(typeof r.metrics.requestsBlocked, 'number')
  await h.close()
})

test('scrubbedEnv: only the allowlist survives; no token, secret, DATABRICKS_*, PG*', () => {
  const dirty = {
    PATH: '/usr/bin',
    HOME: '/home/app',
    TMPDIR: '/tmp',
    LD_LIBRARY_PATH: '/tmp/al2023/lib',
    FONTCONFIG_PATH: '/tmp/fonts',
    LANG: 'C.UTF-8',
    DATABRICKS_TOKEN: 'dapi-should-not-leak',
    DATABRICKS_CLIENT_SECRET: 'nope',
    DATABRICKS_HOST: 'https://x',
    PGPASSWORD: 'pw',
    PGHOST: 'h',
    PG_ENDPOINT: 'e',
    APP_AUDIT_HASH_KEY: 'k',
    AWS_SECRET_ACCESS_KEY: 's',
    OPENAI_API_KEY: 'sk',
    NODE_OPTIONS: '--inspect',
  }
  const clean = scrubbedEnv(dirty)
  for (const k of ['DATABRICKS_TOKEN', 'DATABRICKS_CLIENT_SECRET', 'DATABRICKS_HOST', 'PGPASSWORD', 'PGHOST', 'PG_ENDPOINT', 'APP_AUDIT_HASH_KEY', 'AWS_SECRET_ACCESS_KEY', 'OPENAI_API_KEY', 'NODE_OPTIONS']) {
    assert.equal(k in clean, false, `${k} must not reach the browser`)
  }
  assert.equal(clean.LD_LIBRARY_PATH, '/tmp/al2023/lib', 'the AL2023 libs path is kept (sparticuz)')
  assert.equal(clean.HOME, '/home/app')
  assert.ok(!JSON.stringify(clean).includes('dapi'))
})

test('launch config: sandbox on, scrubbed env, none of the sandbox-off or web-security-off flags', async () => {
  const secret = ['sec', 'ret'].join('')
  const w = fakeWorld()
  const { h } = host(w, { env: { PATH: '/bin', DATABRICKS_TOKEN: secret, PGPASSWORD: secret, HOME: '/h' } })
  await h.render('<section>x</section>')
  const cfg = w.launches[0]
  assert.equal(cfg.chromiumSandbox, true)
  assert.equal(cfg.headless, true)
  assert.ok(!JSON.stringify(cfg.env).includes(secret), 'no secret in the child env')
  assert.deepEqual(Object.keys(cfg.env).sort(), ['HOME', 'PATH'])
  for (const bad of ['--no-sandbox', '--no-zygote', '--single-process', '--disable-setuid-sandbox', '--disable-web-security', '--allow-running-insecure-content', '--disable-site-isolation-trials']) {
    assert.ok(!cfg.args.includes(bad), `${bad} must not be passed`)
  }
  assert.ok(cfg.args.includes('--disable-dev-shm-usage'), 'tiny /dev/shm on Apps')
  await h.close()
})

test('sanitizeBrowserArgs drops the flags sparticuz adds to run as root in Lambda', () => {
  const out = sanitizeBrowserArgs(['--no-sandbox', '--no-zygote', '--single-process', '--disable-setuid-sandbox', '--disable-web-security', '--font-render-hinting=none', '--in-process-gpu'])
  assert.deepEqual(out, ['--font-render-hinting=none', '--in-process-gpu'])
})

test('buildLaunchConfig is pure and sandboxed by default; sandbox:false is explicit', () => {
  assert.equal(buildLaunchConfig({ env: {} }).chromiumSandbox, true)
  assert.equal(buildLaunchConfig({ env: {}, sandbox: false }).chromiumSandbox, false)
})

test('pool of 2: never more than two contexts at once, all jobs finish', async () => {
  const w = fakeWorld()
  w.delayMs = 25
  const { h } = host(w)
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => h.render(`<section>${i}</section>`)))
  assert.equal(rs.length, 6)
  assert.equal(w.maxOpen, 2)
  assert.equal(w.open, 0, 'every context closed')
  await h.close()
})

test('queue of 16: the 19th concurrent job is refused fast, the 18 queued ones still complete', async () => {
  const w = fakeWorld()
  let release!: () => void
  w.gate = new Promise<void>((r) => (release = r))
  const { h } = host(w)
  const accepted = Array.from({ length: 18 }, (_, i) => h.render(`<section>${i}</section>`))
  await new Promise((r) => setTimeout(r, 20))
  const t0 = Date.now()
  await rejects(h.render('<section>overflow</section>'), 'queue_full')
  assert.ok(Date.now() - t0 < 200, 'a fast refusal, not a wait')
  assert.equal(w.maxOpen, 2)
  release()
  const done = await Promise.all(accepted)
  assert.equal(done.length, 18)
  await h.close()
})

test('timeout: a hung page is cut at the job timeout, its context is closed, the host keeps working', async () => {
  const w = fakeWorld()
  w.hang = true
  const { h } = host(w, { jobTimeoutMs: 60 })
  const t0 = Date.now()
  await rejects(h.render('<section>bomb</section>'), 'timeout')
  assert.ok(Date.now() - t0 < 1000)
  assert.equal(w.open, 0)
  assert.equal(w.contextsClosed, 1)
  w.hang = false
  const ok = await h.render('<section>fine</section>')
  assert.ok(ok.lint)
  assert.equal(w.launches.length, 1, 'a timeout does not relaunch the browser')
  await h.close()
})

test('abort signal: a running job rejects aborted and closes its context; a queued job leaves the queue', async () => {
  const w = fakeWorld()
  let release!: () => void
  w.gate = new Promise<void>((r) => (release = r))
  const { h } = host(w, { poolSize: 1, queueMax: 1 })
  const a = new AbortController()
  const running = h.render('<section>a</section>', { signal: a.signal })
  const b = new AbortController()
  const queued = h.render('<section>b</section>', { signal: b.signal })
  await new Promise((r) => setTimeout(r, 20))
  b.abort()
  await rejects(queued, 'aborted')
  a.abort()
  await rejects(running, 'aborted')
  assert.equal(w.open, 0)
  release()
  // the queue slot was freed by the abort: a new job is accepted again
  const again = await h.render('<section>c</section>')
  assert.ok(again.lint)
  await h.close()
})

test('completed renders remove their abort listener from a reused signal', async () => {
  const w = fakeWorld()
  const { h } = host(w)
  const listeners = new Set<EventListenerOrEventListenerObject>()
  const signal = {
    aborted: false,
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => { listeners.add(listener) },
    removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => { listeners.delete(listener) },
  } as unknown as AbortSignal

  for (let i = 0; i < 24; i++) await h.render(`<section>Slide ${i}</section>`, { signal })

  assert.equal(listeners.size, 0, 'completed jobs must not retain abort callbacks')
  await h.close()
})

test('crash: a dead browser fails its in-flight job, then relaunches after the backoff (doubling)', async () => {
  const w = fakeWorld()
  const { h, k } = host(w)
  await h.render('<section>1</section>')
  w.hang = true
  const inflight = h.render('<section>2</section>')
  await new Promise((r) => setTimeout(r, 20))
  w.browsers[0].crash()
  await rejects(inflight, 'crashed')
  w.hang = false
  await h.render('<section>3</section>')
  assert.equal(w.launches.length, 2, 'relaunched')
  assert.deepEqual(k.c.sleeps, [100], 'first relaunch waits the base backoff')
  w.browsers[1].crash()
  await h.render('<section>4</section>')
  assert.equal(w.launches.length, 3)
  assert.deepEqual(k.c.sleeps, [100, 200], 'the backoff doubles')
  await h.close()
})

test('available(): a broken environment is false, never a throw; render says renderer_unavailable', async () => {
  const w = fakeWorld({ launchError: new Error('error while loading shared libraries: libnspr4.so') })
  const { h } = host(w)
  assert.equal(await h.available(), false)
  await rejects(h.render('<section>x</section>'), 'renderer_unavailable')
  const err = await h.render('<section>x</section>').catch((e: unknown) => e)
  assert.ok(isUnavailable(err))
  await h.close() // close on a host that never launched is safe
})

test('available(): a healthy host is true and does not spend a render', async () => {
  const w = fakeWorld()
  const { h } = host(w)
  assert.equal(await h.available(), true)
  assert.equal(w.contextOpts.length, 0)
  await h.close()
})

test('a failed launch is not retried before the backoff, then retried', async () => {
  const w = fakeWorld({ launchError: new Error('boom') })
  const { h, k } = host(w)
  await rejects(h.render('<section>x</section>'), 'renderer_unavailable')
  assert.equal(w.launches.length, 1)
  await rejects(h.render('<section>x</section>'), 'renderer_unavailable')
  assert.equal(w.launches.length, 1, 'still inside the backoff: no new launch attempt')
  k.c.t += 150
  w.launchError = null
  const ok = await h.render('<section>x</section>')
  assert.ok(ok.lint)
  assert.equal(w.launches.length, 2)
  await h.close()
})

test('circuit breaker: 3 crashes in 5 min open it for 10 min, then it half-opens', async () => {
  const w = fakeWorld()
  const { h, k } = host(w, { backoffBaseMs: 1, backoffMaxMs: 1 })
  for (let i = 0; i < 3; i++) {
    await h.render('<section>x</section>')
    w.browsers[i].crash()
  }
  assert.equal(w.launches.length, 3)
  const t0 = Date.now()
  await rejects(h.render('<section>x</section>'), 'breaker_open')
  assert.ok(Date.now() - t0 < 200, 'refused fast')
  assert.equal(w.launches.length, 3, 'no launch while the breaker is open')
  assert.equal(await h.available(), false)
  k.c.t += 10 * 60_000 + 1
  assert.equal(await h.available(), true)
  const ok = await h.render('<section>x</section>')
  assert.ok(ok.lint)
  assert.equal(w.launches.length, 4)
  await h.close()
})

test('circuit breaker: crashes spread over more than 5 minutes do not trip it', async () => {
  const w = fakeWorld()
  const { h, k } = host(w, { backoffBaseMs: 1, backoffMaxMs: 1 })
  for (let i = 0; i < 4; i++) {
    await h.render('<section>x</section>')
    w.browsers[i].crash()
    k.c.t += 3 * 60_000
  }
  const ok = await h.render('<section>x</section>')
  assert.ok(ok.lint)
  await h.close()
})

test('idle close: the browser is closed after the idle window (not a crash) and relaunched on demand', async () => {
  const w = fakeWorld()
  const { h, k } = host(w, { idleCloseMs: 40 })
  await h.render('<section>x</section>')
  assert.equal(w.browsersClosed, 0)
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(w.browsersClosed, 1)
  await h.render('<section>y</section>')
  assert.equal(w.launches.length, 2)
  assert.deepEqual(k.c.sleeps, [], 'an idle close earns no backoff')
  await h.close()
})

test('close(): closes the browser, later renders say closed, close is idempotent', async () => {
  const w = fakeWorld()
  const { h } = host(w)
  await h.render('<section>x</section>')
  await h.close()
  await h.close()
  assert.equal(w.browsersClosed, 1)
  await rejects(h.render('<section>x</section>'), 'closed')
  assert.equal(await h.available(), false)
})

test('a render failure inside the page is render_failed and does not count as a crash', async () => {
  const w = fakeWorld()
  const { h } = host(w, { backoffBaseMs: 1 })
  const orig = w.launcher
  w.launcher = async (cfg: any) => {
    const b = await orig(cfg)
    const nc = b.newContext
    b.newContext = async (o: any) => {
      const c = await nc(o)
      c.newPage = async () => ({ setContent: async () => { throw new Error('Protocol error') }, screenshot: async () => PNG })
      return c
    }
    return b
  }
  const h2 = createChromiumHost({ launcher: w.launcher, env: {}, backoffBaseMs: 1 })
  for (let i = 0; i < 5; i++) await rejects(h2.render('<section>x</section>'), 'render_failed')
  assert.equal(w.launches.length, 1, 'the browser stays up; five bad slides do not trip the breaker')
  await h2.close()
  await h.close()
})

test('logs: a failed launch writes ONE slide_render_unavailable line with the cause and never the slide text', async () => {
  const lines: string[] = []
  const prev = setLogWriter((l: string) => void lines.push(l))
  try {
    const w = fakeWorld({ launchError: new Error('error while loading shared libraries: libnspr4.so') })
    const { h } = host(w)
    await h.render('<section>SECRET-SLIDE-TEXT</section>').catch(() => {})
    await h.render('<section>SECRET-SLIDE-TEXT</section>').catch(() => {})
    const mine = lines.filter((l) => l.includes('slide_render_unavailable'))
    assert.equal(mine.length, 1, 'the second render is refused inside the backoff without another launch or log')
    assert.match(mine[0]!, /libnspr4/)
    assert.ok(!lines.join('\n').includes('SECRET-SLIDE-TEXT'))
    await h.close()
  } finally {
    setLogWriter(prev)
  }
})

test('wipeStaleExtraction: /tmp/chromium without the AL2023 libs is wiped; a complete unpack is left alone', async () => {
  const { mkdtempSync, mkdirSync, existsSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { wipeStaleExtraction } = await import('./chromiumHost.ts')
  const d = mkdtempSync(join(tmpdir(), 'slides-r1-wipe-'))
  try {
    mkdirSync(join(d, 'chromium'))
    mkdirSync(join(d, 'fonts'))
    assert.equal(wipeStaleExtraction(d), true)
    assert.equal(existsSync(join(d, 'chromium')) || existsSync(join(d, 'fonts')), false)
    mkdirSync(join(d, 'chromium'))
    mkdirSync(join(d, 'al2023', 'lib'), { recursive: true })
    assert.equal(wipeStaleExtraction(d), false)
    assert.equal(existsSync(join(d, 'chromium')), true)
    assert.equal(wipeStaleExtraction(join(d, 'nothing-here')), false)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

// Every terminal path of a job detaches its listener from a reused signal: success is the QA r1 case, the rest is the audit of the same leak.
function countingSignal() {
  const listeners = new Set<unknown>()
  const signal = {
    aborted: false,
    addEventListener: (_t: string, l: unknown) => void listeners.add(l),
    removeEventListener: (_t: string, l: unknown) => void listeners.delete(l),
  } as unknown as AbortSignal
  return { signal, listeners }
}

test('a reused signal keeps no listener after a timeout, a render failure, a crash or a refusal', async () => {
  const { signal, listeners } = countingSignal()
  // timeout
  const w = fakeWorld()
  w.hang = true
  const { h } = host(w, { jobTimeoutMs: 30 })
  await rejects(h.render('<section>x</section>', { signal }), 'timeout')
  assert.equal(listeners.size, 0, 'after a timeout')
  // crash in flight
  w.hang = true
  const p = h.render('<section>x</section>', { signal })
  await new Promise((r) => setTimeout(r, 10))
  w.browsers[0].crash()
  await rejects(p, 'crashed')
  assert.equal(listeners.size, 0, 'after a crash')
  await h.close()
  // refused (closed)
  await rejects(h.render('<section>x</section>', { signal }), 'closed')
  assert.equal(listeners.size, 0, 'after a refusal')
  // launch failure
  const w2 = fakeWorld({ launchError: new Error('boom') })
  const { h: h2 } = host(w2)
  await rejects(h2.render('<section>x</section>', { signal }), 'renderer_unavailable')
  assert.equal(listeners.size, 0, 'after a failed launch')
  await h2.close()
  // render failure inside the page
  const w3 = fakeWorld()
  const orig = w3.launcher
  w3.launcher = async (cfg: any) => {
    const b = await orig(cfg)
    const nc = b.newContext
    b.newContext = async (o: any) => {
      const c = await nc(o)
      c.newPage = async () => ({ setContent: async () => { throw new Error('Protocol error') }, screenshot: async () => PNG })
      return c
    }
    return b
  }
  const h3 = createChromiumHost({ launcher: w3.launcher, env: {} })
  await rejects(h3.render('<section>x</section>', { signal }), 'render_failed')
  assert.equal(listeners.size, 0, 'after a render failure')
  await h3.close()
})

// A real AbortController whose abort listeners are counted (add/remove/once-fire), so aborts truly fire.
function realCountingSignal() {
  const ac = new AbortController()
  const live = new Set<unknown>()
  const add = ac.signal.addEventListener.bind(ac.signal)
  const remove = ac.signal.removeEventListener.bind(ac.signal)
  ac.signal.addEventListener = ((t: string, l: any, o?: any) => {
    live.add(l)
    add(t, l, o)
    if (o?.once) add(t, () => live.delete(l), { once: true })
  }) as any
  ac.signal.removeEventListener = ((t: string, l: any, o?: any) => {
    live.delete(l)
    remove(t, l, o)
  }) as any
  return { ac, signal: ac.signal, live }
}

test('aborts really fire: during the browser launch, while queued and while running; no listener or queue slot survives, the host keeps working', async () => {
  const w = fakeWorld()
  // hold the launch open so the first jobs sit in "launching" and "queued"
  let releaseLaunch!: () => void
  const launchGate = new Promise<void>((r) => (releaseLaunch = r))
  const origLauncher = w.launcher
  w.launcher = async (cfg: any) => {
    await launchGate
    return origLauncher(cfg)
  }
  const { h } = host(w, { poolSize: 1, queueMax: 1 })
  const s = realCountingSignal()

  // 1) abort during launch: job A holds the only page slot and waits for the browser
  const launching = h.render('<section>a</section>', { signal: s.signal })
  // 2) job B is queued behind A (queue of 1 is now full) on the SAME signal
  const queued = h.render('<section>b</section>', { signal: s.signal })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(w.launches.length, 0, 'the launch is still pending')
  await rejects(h.render('<section>c</section>', { signal: s.signal }), 'queue_full')
  s.ac.abort()
  await rejects(launching, 'aborted')
  await rejects(queued, 'aborted')
  assert.equal(s.live.size, 0, 'launch-abort and queue-abort left no listener')

  // the launch finishes in the background; the host is healthy and the queue slots are free again
  releaseLaunch()
  const ok = await h.render('<section>d</section>')
  assert.ok(ok.lint)
  const ok2 = await Promise.all([h.render('<section>e</section>'), h.render('<section>f</section>')])
  assert.equal(ok2.length, 2, 'the aborted jobs freed their slot and their queue place')

  // 3) abort while running (the page is blocked)
  let releasePage!: () => void
  w.gate = new Promise<void>((r) => (releasePage = r))
  const s2 = realCountingSignal()
  const running = h.render('<section>g</section>', { signal: s2.signal })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(s2.live.size > 0, true, 'a running job listens for the abort')
  s2.ac.abort()
  await rejects(running, 'aborted')
  assert.equal(s2.live.size, 0, 'running-abort left no listener')
  assert.equal(w.open, 0, 'its context was closed')
  releasePage()
  w.gate = null
  await h.close()
})

test('no per-job timers are left pending after renders (the context-close guard is cleared)', async () => {
  const w = fakeWorld()
  const { h } = host(w, { idleCloseMs: 3_600_000 })
  const before = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
  for (let i = 0; i < 10; i++) await h.render('<section>x</section>')
  const after = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
  assert.ok(after - before <= 1, `only the idle timer may remain, got +${after - before}`)
  await h.close()
})

test('closing a host detaches the abort listener from queued jobs', async () => {
  const { signal, listeners } = countingSignal()
  const w = fakeWorld()
  let release!: () => void
  w.gate = new Promise<void>((resolve) => (release = resolve))
  const { h } = host(w, { poolSize: 1, queueMax: 1 })
  const running = h.render('<section>running</section>')
  const queued = h.render('<section>queued</section>', { signal })

  await new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 1000
    const check = () => {
      if (w.docs.length > 0) resolve()
      else if (Date.now() >= deadline) reject(new Error('running render did not reach setContent'))
      else setImmediate(check)
    }
    check()
  })
  await h.close()
  await rejects(queued, 'closed')
  const listenersAfterClose = listeners.size
  release()
  await running
  assert.equal(listenersAfterClose, 0, 'host close must detach queued-job listeners')
})


// ---- F4: the fit is an option; a fit that cannot run never costs the slide its review ------------------------------------------------------------------------

test('fit: a fit that throws in the page falls back to the plain render (lint and PNG), and the log says nothing of the error', async () => {
  const w = fakeWorld()
  w.failFit = true
  const lines: string[] = []
  const prev = setLogWriter((l: string) => lines.push(l))
  try {
    const { h } = host(w)
    const r = await h.render('<section><h1>ZZ-SECRET-SLIDE-TEXT</h1></section>', { fit: {} })
    assert.equal(r.fit, undefined)
    assert.equal(r.html, undefined)
    assert.deepEqual(r.lint, REPORT)
    assert.ok(r.png)
    assert.ok(lines.some((l) => /slide_render_fit_failed/.test(l)), 'one warn names the event')
    assert.ok(!lines.join('\n').includes('ZZ-SECRET-SLIDE-TEXT'), 'no slide text and no error text in the log')
    await h.close()
  } finally {
    setLogWriter(prev)
  }
})

test('fit: without the option the page never sees the fit script', async () => {
  const w = fakeWorld()
  w.failFit = true // would fail the render if the fit ran
  const { h } = host(w)
  const r = await h.render('<section><h1>x</h1></section>')
  assert.deepEqual(r.lint, REPORT)
  assert.equal(r.fit, undefined)
  await h.close()
})
