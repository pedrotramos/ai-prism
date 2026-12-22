import { DEFAULT_ROUTING_POLICY, effectiveMode } from '../modelRoutingPolicy.ts'
import type { ModelRoutingPolicy } from '../modelRoutingPolicy.ts'
import { MODEL_ROUTER_DEFAULT_ENDPOINT, startModelRoute } from '../modelRouter.ts'
import type { RouteDecision, RouterAnswer, RouterInput, RouterStatus } from '../modelRouter.ts'
import { reportUsage } from '../../../llm.ts'
import type { Loose } from './types.ts'
import { attachmentsOf } from './notices.ts'
import { turnDeps } from './engine.ts'

// Builds the model conversation for one turn. `userText` drives capability
// gating, skills and retrieval; `history` is the full owner-scoped history (its
// last message is the user turn being answered). Only /api/chat passes
// attachments (pptxDeckBrief, imageAttachments, classifyOpts). Returns the
// runAssistantTurn arguments plus what finishTurn needs.
// `headless` ({ caps, webSearch }) is set only by runTurnHeadless: the agent's tools are an explicit grant, so the
// intent classifier is skipped, the capabilities are exactly the granted ones, web search is on only when listed,
// and neither authored skills nor history retrieval (the owner's other chats) are consulted.
// Evidence for an uncertainty review date is derived from the prompt itself, so it cannot drift from what the model saw:
// the user's own text, the last user message (which carries the attachment text the route folded in) and every message
// the turn tags with userSide() (attachment content delivered as a separate system message, e.g. a .pptx brief with its
// speaker notes). Policies, skills and recalled context are never evidence; turnEvidence.test.ts makes each push say which.
const USER_SIDE = Symbol.for('prism.userSideEvidence')

export function userSide<T extends object>(msg: T): T {
  ;(msg as Loose)[USER_SIDE] = true // a symbol key: never serialized into the gateway body
  return msg
}

// Limitation (D79): evidence is TEXT. The server has no OCR or vision step, so a date that is visible only inside an
// attached image (an image_url part) is not evidence and textOfContent skips it: the item and its reason stay, reviewBy is
// dropped. Revisit with the 2.1 vision/OCR work, not here.
const textOfContent = (c: unknown): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: Loose) => (typeof p?.text === 'string' ? p.text : '')).join('\n') : ''

export function userSideEvidence(apiMessages: Loose[], userText: unknown): string {
  const msgs = Array.isArray(apiMessages) ? apiMessages : []
  const lastUser = [...msgs].reverse().find((m: Loose) => m?.role === 'user')
  return [typeof userText === 'string' ? userText : '', textOfContent(lastUser?.content), ...msgs.filter((m: Loose) => m?.[USER_SIDE]).map((m: Loose) => textOfContent(m.content))].join('\n')
}

// ---- smart routing (OpenJev picks the tier and the reasoning level; design-routing.md, T4) ----
//
// Behind the org policy mode: `off` (nothing happens), `shadow` (every interactive turn asks the router so the distribution can be
// read, the verdict is never applied) and `on` (a turn that opted in with the model `auto` runs the decided model and effort; a turn
// with a concrete model makes NO router call). The call starts at the turn's first line and overlaps the intent classifier; only an
// applied decision awaits it (capped at ROUTER_TIMEOUT_MS), shadow never does. Headless runs are never routed. The three routes go
// through prepareTurn / finishTurn, so they cannot drift apart.
type RouteName = 'chat' | 'continue' | 'regenerate'

export interface TurnRouting {
  mode: 'shadow' | 'on'
  route: RouteName
  policy: ModelRoutingPolicy
  auto: boolean
  /** the router request; null when none was made (mode on with a concrete model) */
  call: ReturnType<typeof startModelRoute> | null
  settled: { status: RouterStatus; answer: RouterAnswer | null } | null
  decision: RouteDecision | null
  applied: boolean
  reported: boolean
}

export const routerEndpoint = (): string | null => {
  const v = process.env.MODEL_ROUTER_ENDPOINT
  return v === undefined ? MODEL_ROUTER_DEFAULT_ENDPOINT : v.trim() || null
}

const textOfMessage = (m: Loose): string => (typeof m?.content === 'string' ? m.content : '')

/** What the router may see: this message, up to the two before it (its own bounds apply), the last artifact kind and attachment counts. No tool names. */
function routerInputOf(userText: string, history: Loose[], imageCount: number): RouterInput {
  const users = (Array.isArray(history) ? history : []).filter((m: Loose) => m?.role === 'user')
  if (users.length && textOfMessage(users[users.length - 1]) === userText) users.pop() // the current message is `message`, not a prior turn
  let previousArtifact: RouterInput['previousArtifact'] = null
  for (let i = (history?.length ?? 0) - 1; i >= 0 && !previousArtifact; i--) {
    for (const b of Array.isArray(history[i]?.blocks) ? history[i].blocks : []) {
      const t = b?.type
      previousArtifact = t === 'deck-html' ? 'deck' : t === 'spreadsheet' || t === 'document' || t === 'image' ? t : previousArtifact
      if (previousArtifact) break
    }
  }
  return {
    message: userText,
    recentUserTurns: users.slice(-2).map(textOfMessage),
    previousArtifact,
    imageCount,
    fileCount: attachmentsOf(history).length,
  }
}

/** Reads the policy and, when the mode asks for it, starts the router call. Never rejects; null = this turn is not part of routing. */
export async function beginRouting({ req, opts, route, userText, history, imageCount, signal }: Loose): Promise<TurnRouting | null> {
  try {
    const policy: ModelRoutingPolicy = await Promise.resolve(turnDeps.getRoutingPolicy(req.email, req.token)).catch(() => DEFAULT_ROUTING_POLICY)
    const mode = effectiveMode(policy)
    if (mode === 'off') return null
    const auto = opts.auto === true // the sentinel, or a request with no model while routing is available (turnOptionsFor)
    const call = mode === 'shadow' || auto ? startModelRoute(req.token, routerInputOf(userText, history, imageCount), signal) : null
    const routing: TurnRouting = { mode, route, policy, auto, call, settled: null, decision: null, applied: false, reported: false }
    // note the answer the moment it lands, so the commit can ask "is it here yet?" without ever waiting for it
    void call?.answer.then((v) => {
      routing.settled ??= v
    })
    return routing
  } catch {
    return null
  }
}

/** The router's answer for this turn (already bounded by its own cap). */
export async function settleRouting(r: TurnRouting): Promise<{ status: RouterStatus; answer: RouterAnswer | null }> {
  r.settled ??= r.call ? await r.call.answer : { status: 'skipped', answer: null }
  return r.settled
}

/** One ledger row for the router call, inside the turn's usage scope: buffered with the turn, dropped on cancel (like intent_openjev). */
export function reportRouterUsage(r: TurnRouting): void {
  const u = r.settled?.answer?.usage
  const endpoint = routerEndpoint()
  if (r.reported || !u || !endpoint) return
  r.reported = true
  reportUsage('model_route', endpoint, { prompt_tokens: u.input_tokens, completion_tokens: u.output_tokens })
}
