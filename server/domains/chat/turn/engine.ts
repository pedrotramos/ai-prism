import { getSelectedDeckTemplate } from '../../../db/deckTemplates.ts'
import { getSelectedImageModel } from '../../../db/images.ts'
import { listModelOverrides } from '../../../db/modelOverrides.ts'
import { commitTurnAnswer } from '../../../db/turnCommit.ts'
import { invokeTool } from '../tools.ts'
import { getRoutingPolicy } from '../../../db/modelRouting.ts'
import { runExtraction } from '../archive/pool.ts'
import { createArchiveQuota } from '../../../middleware/rateLimit.ts'
import { runModelToolLoop } from '../modelToolLoop.ts'
import { logger } from '../../../log.ts'
import type { Loose } from './types.ts'

// ---- the shared turn engine ----
//
// The three turn routes differ only in their input (a new user message + files;
// a trailing unanswered user message; the history before one assistant message)
// and in their SSE envelope (`meta`/`title` on /api/chat, `variant` on the other
// two). Everything between — model options, capability gating, the lazy deck
// template, the system messages, the history replay, tools, the tool loop, the
// deck expansion, block extraction, notices, persistence and the blocks/usage
// events — lives once in prepareTurn → runAssistantTurn → finishTurn, so the
// routes cannot drift apart again (the reported regenerate deck bug).

// Indirection for the heavy deck-template read so the route tests can count
// loads; production code always calls through this object.
// `now` is the clock the uncertainty review-date window reads (a test pins it)
// `imageModels` is where the per-turn image model choice reads the admin's overrides and the user's saved pick
export const turnDeps = {
  getSelectedDeckTemplate,
  commitTurnAnswer,
  invokeTool,
  now: (): Date => new Date(),
  imageModels: { listOverrides: listModelOverrides, getSaved: getSelectedImageModel } as ImageModelDeps,
  // the org smart-routing policy (cached 30 s); a test pins it
  getRoutingPolicy,
  // one ZIP/folder extraction through the archive pool (a test replaces it to force zip_busy)
  runExtraction,
}

// What a REFUSED archive costs the hourly inflated-bytes quota: the bytes the guard really inflated before it refused (the
// refusal carries them, across the worker boundary; 0 for a header-only refusal), or what was uploaded if that is more. A busy
// pool or a missing worker did no work and costs nothing.
export function refusalCharge(e: { code: string; inflatedBytes?: number }, compressedBytes: number): number {
  if (e.code === 'zip_busy' || e.code === 'zip_unavailable') return 0
  return Math.max(Number.isFinite(e.inflatedBytes) ? (e.inflatedBytes as number) : 0, compressedBytes)
}

// Per-user archive quota (10 archives / 10 min, 1 GiB inflated / hour, 1 extraction in flight): in memory, per instance.
export const archiveQuota = createArchiveQuota()

// The tool-calling loop of the turn lives in server/domains/chat/modelToolLoop.ts; the tool invoker is read through turnDeps at call
// time so a test that swaps turnDeps.invokeTool still intercepts it.
export const runAssistantTurn = (ctx: Loose) => runModelToolLoop(ctx, { invokeTool: (...a: Loose[]) => (turnDeps.invokeTool as Loose)(...a) })

// Context providers: extra system messages for a turn (e.g. user memory),
// registered once at boot. Each runs as
//   async ({ req, sessionId, history }) => [systemMessage | string, ...]
// after the skills message and before the history replay, in registration
// order, on all three routes. A provider that throws costs only its own
// messages, never the turn. There is no timeout: a provider must bound its own
// I/O, since a hanging one holds the turn (and its session lock). Returns an
// unregister function.
// `{ headless: true }` opts a provider into unattended runs (runTurnHeadless); the default is false, so a provider
// that reads the owner's memories or projects never runs for a scheduled agent without being written for it.
const contextProviders: Loose = []

export function registerTurnContextProvider(provider: Loose, { headless = false }: { headless?: boolean } = {}) {
  if (typeof provider !== 'function') throw new TypeError('registerTurnContextProvider needs a function')
  const entry = { provider, headless }
  contextProviders.push(entry)
  return () => {
    const i: Loose = contextProviders.indexOf(entry)
    if (i >= 0) contextProviders.splice(i, 1)
  }
}

export async function runContextProviders(req: Loose, sessionId: Loose, history: Loose, { headless = false }: { headless?: boolean } = {}) {
  const results: Loose = await Promise.all(
    contextProviders.slice().filter((e: Loose) => !headless || e.headless).map(async ({ provider }: Loose) => {
      try {
        const out = await provider({ req, sessionId, history })
        return Array.isArray(out) ? out : []
      } catch (e: Loose) {
        logger.warn('turn context provider failed', { err: e })
        return []
      }
    })
  )
  // providers may only add SYSTEM context: anything else is coerced, empties dropped
  return results
    .flat()
    .map((m: Loose) => (typeof m === 'string' ? m : m?.content))
    .filter((c: Loose) => typeof c === 'string' && c.trim())
    .map((content: Loose) => ({ role: 'system', content }))
}

// Completion hooks: background work after a turn (e.g. memory extraction),
// registered once at boot. Each runs as
//   hook({ req, sessionId, route, userText })
// on all three routes, only for a turn whose answer was committed and fully
// sent (`done` written, the response ended) — never for a cancelled or failed
// turn — so a hook is off the TTFT path and adds nothing to the turn's end. The
// turn does not await a hook; one that throws is logged and costs only itself.
// A hook bounds its own I/O. Returns an unregister function.
const completionHooks: Loose = []

export function registerTurnCompletionHook(hook: Loose, { headless = false }: { headless?: boolean } = {}) {
  if (typeof hook !== 'function') throw new TypeError('registerTurnCompletionHook needs a function')
  const entry = { hook, headless }
  completionHooks.push(entry)
  return () => {
    const i: Loose = completionHooks.indexOf(entry)
    if (i >= 0) completionHooks.splice(i, 1)
  }
}

export function runCompletionHooks(args: Loose, { headless = false }: { headless?: boolean } = {}) {
  for (const { hook } of completionHooks.slice().filter((e: Loose) => !headless || e.headless)) {
    try {
      Promise.resolve(hook(args)).catch((e: Loose) => logger.warn('turn completion hook failed', { err: e }))
    } catch (e: Loose) {
      logger.warn('turn completion hook failed', { err: e })
    }
  }
}

export type ImageModelDeps = { listOverrides: (email: string, token: string) => Promise<any>; getSaved: (email: string, token: string) => Promise<string | null> }
