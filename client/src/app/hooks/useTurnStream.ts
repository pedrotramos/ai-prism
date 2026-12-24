import { useCallback, useEffect, useRef, useState } from 'react'
import { applySlideDelta } from '../../components/deck/liveSlide.ts'
import { applySlideReview, createDeckPhaseTracker } from '../../components/deck/deckReview.ts'
import type { ReviewSummaryLike } from '../../components/deck/deckReview.ts'
import { backgroundTurn, cancelTurn, getActiveTurn, getJSON, lookupActiveTurn, patchJSON, postJSON, streamChat, streamContinue, streamRegenerate, streamTurnEvents } from '../../api.ts'
import { createRunTracker, followRun } from '../../lib/turnFollow.ts'
import type { OnFrame } from '../../lib/turnFollow.ts'
import { createPacer } from '../../lib/streamPacer.ts'
import { streamMotionOn } from '../../lib/streamPrefs.ts'
import { prepareMediaFiles } from '../../lib/mediaChunk.ts'
import { replaceHash } from '../../lib/hashRouter.ts'
import { insertCompactionDivider, parseCompactCommand } from '../../lib/compaction.ts'
import { reasoningEffortFor } from '../../lib/reasoningEffort.ts'
import { resolveChatModel, routeEventPatch } from '../../lib/modelRouting.ts'
import { emitArtifactPhase, emitArtifactVersion } from '../../lib/artifactEvents.ts'
import type { ArtifactPhaseDetail, ArtifactVersionDetail } from '../../lib/artifactEvents.ts'
import type { EditRefusal } from '../../components/studio/versionsLogic.ts'
import type { useT } from '../../lib/i18n.tsx'
import type { ToastsState } from '../Toasts.tsx'
import { withNewSession } from './useSessions.ts'
import { provisionalTitle } from '../../../../shared/provisionalTitle.ts'
import type { NewChatRow } from '../../lib/useTurnUnread.ts'
import { attachmentManifest, bundleOriginOf, isRefusalCode, refusalText } from '../../lib/folderBundle.ts'
import type { ChatMessage, RetryRoute, SessionsState } from './useSessions.ts'
import type { SettingsState } from './useSettingsState.ts'
import type { StudiosState } from './useStudios.ts'

type Translate = ReturnType<typeof useT>
type Id = string | number

/** Patch the message a stream writes into: an object is merged, a function maps the previous one. */
type SetTarget = (patch: Partial<ChatMessage> | ((m: ChatMessage) => ChatMessage)) => void

/** The SSE frames the turn routes emit (server/routes). Anything else is ignored by the handler. */
type TurnEvent =
  | { type: 'meta'; sessionId: Id; isNew?: boolean; title?: string }
  | { type: 'token'; value: string }
  | { type: 'replay_end' }
  | { type: 'usage'; usage: { prompt_tokens: number; completion_tokens: number } }
  | { type: 'model_route'; model: string; tier: string; reasoning?: string | null }
  | { type: 'deck_stream_start'; title?: string; total?: number }
  | { type: 'deck_slide'; index: number; html: string }
  | { type: 'deck_slide_delta'; index: number; attempt: number; chunk: string; reset?: boolean }
  | { type: 'deck_slide_review'; index: number; state: string; attempt?: number; counts?: Record<string, number> }
  | { type: 'deck_review_summary'; summary: ReviewSummaryLike }
  | { type: 'reasoning'; value: string }
  | { type: 'skill_active'; skills?: unknown[] }
  | { type: 'tool_call'; id: string; name?: string; label?: string; args?: unknown }
  | { type: 'tool_progress'; id: string; elapsedMs?: number }
  | { type: 'tool_approval'; approvalId: string; nonce: string; toolCallId: string; server: string; tool: string; args?: string; argsTruncated?: boolean; expiresAt?: string }
  | { type: 'tool_result'; id: string; status?: string; result?: unknown; durationMs?: number; meta?: unknown }
  | { type: 'source'; toolCallId?: string | null; sources: StreamSource[] }
  | { type: 'blocks'; content: string; blocks: { type?: string; deckId?: Id }[]; sources?: StreamSource[] }
  | { type: 'title'; sessionId: Id; title: string }
  | { type: 'notice'; code?: string; message: string }
  | ({ type: 'artifact_phase' } & ArtifactPhaseDetail)
  | ({ type: 'artifact_version' } & ArtifactVersionDetail)
  | ({ type: 'artifact_edit_refused' } & EditRefusal)
  | { type: 'error'; error: string; code?: string }

// One entry of the turn's source registry as the server streams it (server MessageSource). Only `id` is read
// here; the chat row reads the rest (message/citationMarks.ts).
interface StreamSource {
  id: string
  n: number | null
  [key: string]: unknown
}
// the chat row carries the registry next to its other fields (ChatMessage is owned by useSessions.ts)
type WithSources = ChatMessage & { sources?: StreamSource[] }

// what the SSE parser hands over: a frame whose shape the server owns
interface RawStreamEvent {
  type?: string
  [key: string]: unknown
}

interface SSEHandlerArgs {
  setTarget: SetTarget
  accRef: { value: string }
  onError?: (text: string) => void
  setDeckStudioId: StudiosState['setDeckStudioId']
  setStreamingDeck: StudiosState['setStreamingDeck']
  onMeta?: (ev: Extract<TurnEvent, { type: 'meta' }>) => void
  onTitle?: (ev: Extract<TurnEvent, { type: 'title' }>) => void
  deckFailMsg?: string
  /** the text a stream `error` shows in the bubble (a refusal code becomes its copy); `onError` and `streamErrors` keep the raw text */
  errorText?: (error: string) => string
}

/** What a failed turn knows about itself; the route decides which fields exist. */
type TurnFailure = { knownIds?: Id[] } & (
  | { route: 'send'; prompt: string; attachments?: string | null; files?: File[] }
  | { route: 'continue'; prompt?: undefined; attachments?: undefined; files?: undefined }
  | { route: 'regenerate'; messageId: Id; prompt?: undefined; attachments?: undefined; files?: undefined }
)
type FailedTurn = TurnFailure & { error: string; partial?: string; model?: string; messageId?: Id }

type RetryPlan =
  | { route: 'send'; prompt: string; files: File[]; keep: number }
  | { route: 'continue'; keep: number }
  | { route: 'regenerate'; messageId: Id }

// The three turn routes (send = POST /api/chat, continue, regenerate) and the
// actions built on them (edit, question answers, retry). They share one SSE
// handler and one failure path, so a failed turn looks the same whichever
// route produced it: the user's prompt stays in the thread, the assistant row
// carries `error` and the chat shows an inline error with Retry.

// Fires a desktop notification when a turn finishes — only if the user enabled
// it AND the tab is in the background (no point notifying about something
// they're already watching). Best-effort: silently no-ops without permission.
export function notifyTurnDone(enabled: boolean, t: Translate, name: string): void {
  if (!enabled) return
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') return
  try {
    new Notification(name, {
      body: t('notify.ready'),
      tag: 'ai-prism-turn', // collapse repeats into one
    })
  } catch {}
}

// Shared SSE event handler for the three streaming flows (send / regenerate /
// continue). They differ only in HOW they locate & patch the target message
// (`setTarget`) and in a couple of flow-specific events (meta/title on send);
// everything else — tokens, tool chips, skill badges, blocks, errors — is
// identical, so it lives here once. `accRef` holds the running text buffer
// (mutable so token/blocks can rewrite it). `opts` supplies flow-specific
// hooks: onMeta, onTitle. Returns an (ev) => void for the stream consumer.
//   setTarget(patch): patch may be an object (merged) or a fn (prev => next).
// `onError(text)` reports a stream `error` event (and the deck failure notice);
// the events are also kept in `handler.streamErrors` for detectTurnFailure.
export function makeSSEHandler({ setTarget, accRef, onError, setDeckStudioId, setStreamingDeck, onMeta, onTitle, deckFailMsg, errorText }: SSEHandlerArgs) {
  // Deck streaming lifecycle guard: `deck_stream_start` opens the Studio in a live
  // "Building the slides…" state, and normally the `blocks` event (carrying the
  // persisted deck) supersedes it. If the turn ends WITHOUT ever delivering a deck
  // — the model's outline came back truncated/unparseable (common with
  // reasoning-heavy models that spend the token budget on thinking), the stream
  // errored, or was aborted — nothing would otherwise clear the streaming state and
  // the Studio spins forever (the reported bug). We track both edges and, in
  // finalize (run in every stream `finally`), tear the streaming deck down and
  // surface an honest error instead of leaving a dead spinner.
  let deckStreamStarted = false
  // the lock's phase of the deck this turn streams (null id for a create, the persisted id for an update_deck) arrives BEFORE its deck_stream_start: kept here until the streaming deck exists
  const deckPhase = createDeckPhaseTracker()
  let deckDelivered = false
  // Coalesce high-frequency content updates into ONE paint per animation frame
  // instead of one setState (→ full App re-render + markdown reparse) per token.
  // `accRef.value` is the single source of truth for the streamed text, so the
  // scheduled flush always reads the latest value: no token is ever dropped,
  // and any event that rewrites content (blocks/error) also updates accRef so
  // the next flush stays consistent. A pending frame fires within ~16ms; the
  // stream's `finally` reload then overwrites with authoritative server content.
  //
  // smooth-stream: the text is not painted as it arrives but through a pacer (lib/streamPacer.ts) that reveals a growing prefix of it every frame,
  // so a burst from the network shows as a steady flow (the lag behind the network is bounded). Anything that rewrites the text apart from a
  // token (a tool marker, the blocks, a notice, an error, the end of the turn) is a sequence point: it reveals everything first.
  const motion = streamMotionOn() // the preference (Settings → Preferences) and prefers-reduced-motion: off = each chunk shown at the next frame, no fade
  const pacer = createPacer({
    getText: () => accRef.value,
    paint: (n) => setTarget({ content: n >= accRef.value.length ? accRef.value : accRef.value.slice(0, n) }),
    now: () => performance.now(),
    raf: (cb) => requestAnimationFrame(cb),
    caf: (h) => cancelAnimationFrame(h),
    paced: motion,
    hidden: () => typeof document !== 'undefined' && document.hidden,
    onVisibility: (cb) => {
      if (typeof document === 'undefined') return () => {}
      document.addEventListener('visibilitychange', cb)
      return () => document.removeEventListener('visibilitychange', cb)
    },
  })
  // a re-attach replays the frames it missed (or the whole run): until the server's `replay_end` frame (the live point) tokens are history, shown at the
  // next frame, not re-typed
  let replaying = false
  // after Stop the buffered answer is never shown: what a notice, an error or a tool marker adds is kept here and painted after the frozen prefix
  let late = ''
  let settled = false // the server's final `blocks` came: its content is the truth, whatever was frozen
  const visible = () => (pacer.frozen() && !settled ? accRef.value.slice(0, pacer.shown()) + late : accRef.value)
  const append = (s: string) => {
    accRef.value += s
    if (pacer.frozen()) late += s
  }
  const streamErrors: string[] = []
  const handler = (raw: RawStreamEvent) => {
    // cast: the SSE parser yields untyped frames; the shapes are the server's contract
    const ev = raw as unknown as TurnEvent
    switch (ev.type) {
      case 'meta':
        onMeta?.(ev)
        break
      case 'token':
        accRef.value += ev.value
        pacer.push(replaying ? 0 : undefined)
        break
      case 'usage':
        setTarget({ prompt_tokens: ev.usage.prompt_tokens, completion_tokens: ev.usage.completion_tokens })
        break
      case 'model_route':
        // smart routing (Auto): the router's pick, before the first token. The model chip reads "Auto → model · level" while
        // the answer streams; the reload after the turn brings the full record (with the router cost) for the owner.
        setTarget(routeEventPatch(ev))
        break
      case 'deck_stream_start':
        // pure-HTML deck engine: the model started writing a deck. Open the
        // Studio immediately with an empty live deck so slides stream IN (kills
        // the blind spinner). The persisted deck (blocks event) supersedes it.
        // `total` (slides planned) drives "Building slide N of M"; absent when the
        // model writes the deck inline and the count is unknown until it ends
        setStreamingDeck?.({ title: ev.title || '', total: Number.isInteger(ev.total) ? ev.total : null, slides: [], meta: { format: 'html' }, streaming: true, phase: deckPhase.start() })
        setDeckStudioId?.('streaming')
        deckStreamStarted = true
        break
      case 'deck_slide':
        // one slide finished — append/replace at its index so thumbnails build
        // up live, in order.
        setStreamingDeck?.((d) => {
          const slides = (d?.slides || []).slice()
          slides[ev.index] = ev.html
          // the finished slide supersedes its live (partial) copy
          const live = { ...(d?.live || {}) }
          delete live[ev.index]
          return { ...(d || { meta: { format: 'html' }, streaming: true }), slides, live }
        })
        break
      case 'deck_slide_delta':
        // live build: the slide being written, part by part (server/deckSlideStream.ts). Append-only per slide; the same handler
        // serves a replay from seq 0 after a re-attach, so the live view is rebuilt from the persisted frames
        setStreamingDeck?.((d) => {
          // the slot exists from its first delta (a real undefined, not a hole: the rail maps over it), so the rail shows it building
          const slides = (d?.slides || []).slice()
          while (slides.length <= ev.index) slides.push(undefined)
          return { ...(d || { meta: { format: 'html' }, streaming: true }), slides, live: applySlideDelta(d?.live, ev) }
        })
        break
      case 'deck_slide_review':
        // the visual review of a slide (design-slides §4.5): the rail chip follows it. Only a deck already streaming is touched: a review event never opens one
        setStreamingDeck?.((d) => (d ? { ...d, reviews: applySlideReview(d.reviews, ev) } : d))
        break
      case 'deck_review_summary':
        setStreamingDeck?.((d) => (d ? { ...d, review: ev.summary } : d))
        break
      case 'reasoning':
        // native reasoning/thinking tokens streamed by the model — shown live in
        // a collapsible trace (ReasoningTrace). The server accumulates the full
        // trace and persists it with the message, so it survives a reload; here
        // we keep only a generous rolling window (bounding client memory during
        // very long runs — the reload then swaps in the full stored trace).
        setTarget((m) => ({ ...m, reasoning: ((m.reasoning || '') + ev.value).slice(-8000) }))
        break
      case 'skill_active':
        // ephemeral: which authored skills the router activated this turn. Shown
        // as a badge while the turn streams; not persisted, so it's gone on
        // reload (the server doesn't store it on the message).
        setTarget((m) => ({ ...m, activeSkills: ev.skills || [] }))
        break
      case 'tool_call':
        // inline {{toolcall:ID}} marker (mirrors the server) so the chip renders
        // at this exact point in the narrative, not grouped before the answer
        append(`\n\n{{toolcall:${ev.id}}}\n\n`)
        setTarget((m) => ({
          ...m,
          content: visible(),
          toolCalls: [...(m.toolCalls || []), { id: ev.id, name: ev.name, label: ev.label, args: ev.args, status: 'running', startedAt: Date.now() }],
        }))
        pacer.flush()
        break
      case 'tool_progress':
        setTarget((m) => ({
          ...m,
          toolCalls: (m.toolCalls || []).map((tc) => (tc.id === ev.id ? { ...tc, elapsedMs: ev.elapsedMs } : tc)),
        }))
        break
      case 'tool_approval':
        // C-06: the call waits for the user: the card shows on its tool call until the result arrives
        setTarget((m) => ({
          ...m,
          toolCalls: (m.toolCalls || []).map((tc) =>
            tc.id === ev.toolCallId ? { ...tc, approval: { approvalId: ev.approvalId, nonce: ev.nonce, server: ev.server, tool: ev.tool, args: ev.args, argsTruncated: ev.argsTruncated, expiresAt: ev.expiresAt } } : tc
          ),
        }))
        break
      case 'tool_result':
        setTarget((m) => ({
          ...m,
          toolCalls: (m.toolCalls || []).map((tc) =>
            tc.id === ev.id ? { ...tc, ...(tc.approval ? { approval: null } : {}), status: ev.status, result: ev.result, durationMs: ev.durationMs, ...(ev.meta ? { meta: ev.meta } : {}) } : tc
          ),
        }))
        break
      case 'source':
        // sources a tool produced this turn: known ids are what lets a live [[S1]] become a chip
        setTarget((m) => {
          const have = (m as WithSources).sources || []
          const add = (ev.sources || []).filter((x) => x && typeof x.id === 'string' && !have.some((h) => h.id === x.id))
          const next: WithSources = { ...m, sources: [...have, ...add] }
          return next
        })
        break
      case 'blocks':
        // backend swaps the raw ```prism-block fences for {{block:N}}
        // placeholders in `content` — replace wholesale so it matches exactly
        // what gets persisted/reloaded. `sources` (when the turn had any) is the
        // final registry with the display numbers of the cited ones.
        accRef.value = ev.content
        settled = true
        pacer.flush()
        setTarget((m) => {
          // the stored content carries the refusal notice as text: the live element is replaced, never shown twice
          const next: WithSources = { ...m, content: ev.content, blocks: ev.blocks, refusals: undefined, ...(Array.isArray(ev.sources) ? { sources: ev.sources } : {}) }
          return next
        })
        {
          const freshDeck = ev.blocks.find((b) => (b.type === 'deck' || b.type === 'deck-html') && b.deckId)
          if (freshDeck) {
            deckDelivered = true
            setDeckStudioId(freshDeck.deckId!) // the find() predicate checked it
            // the persisted deck now supersedes the live-streamed one
            setStreamingDeck?.(null)
          }
        }
        break
      case 'title':
        onTitle?.(ev)
        break
      case 'replay_end':
        // the server has sent everything it had when this connection opened: what follows is live
        replaying = false
        break
      // versioning-v4: an AI edit holds an artifact (the studio of that artifact locks), its sealed version landed (it unlocks and reloads), or the edit was refused
      // (no row, no version: a notice under the answer, once per artifact). The three turn routes share this handler, so they stay in parity.
      case 'artifact_phase':
        // the phase of the deck the turn streams (a create: null id; an update_deck: its own id) rides the streaming deck, which is what the studio's banner reads
        if (ev.artifactKind === 'deck' && deckPhase.onPhase(ev.artifactId, ev.phase)) {
          const phase = deckPhase.phase
          setStreamingDeck?.((d) => (d ? { ...d, phase } : d))
        }
        emitArtifactPhase({ artifactKind: ev.artifactKind, artifactId: ev.artifactId, phase: ev.phase, versionNo: ev.versionNo })
        break
      case 'artifact_version':
        emitArtifactVersion({ artifactKind: ev.artifactKind, artifactId: ev.artifactId, versionNo: ev.versionNo, source: ev.source })
        break
      case 'artifact_edit_refused':
        setTarget((m) => {
          const have = m.refusals || []
          if (have.some((r) => r.artifactKind === ev.artifactKind && String(r.artifactId) === String(ev.artifactId))) return m
          const { artifactKind, artifactId, reason, phase, retryAfterMs } = ev
          return { ...m, refusals: [...have, { artifactKind, artifactId, reason, phase, retryAfterMs }] }
        })
        break
      case 'notice':
        // an informational line the server also persists in the answer (e.g. the image model it replaced): inline, not a failure
        if (ev.message) {
          append((accRef.value ? '\n\n' : '') + ev.message)
          setTarget({ content: visible() })
          pacer.flush()
        }
        break
      case 'error':
        streamErrors.push(ev.error)
        onError?.(ev.error)
        append((accRef.value ? '\n\n' : '') + `⚠️ ${errorText ? errorText(ev.error) : ev.error}`)
        setTarget({ content: visible() })
        pacer.flush()
        break
      default:
        break
    }
  }
  handler.streamErrors = streamErrors
  handler.text = () => accRef.value
  /** Stop: what is on screen stays (nothing more is typed out); the end of the turn then shows what the server kept */
  handler.freeze = () => pacer.freeze()
  /** the frames that follow are a replay (a re-attach), up to the server's replay_end frame: shown at the next frame, not re-typed */
  handler.markReplay = () => {
    replaying = true
  }
  // Cancel any scheduled frame and paint the final accumulated text once, so
  // the last tokens land even if the stream ends between frames. Callers invoke
  // this before their authoritative reload.
  /** the end of the turn: the typing finishes what is left within a short cap (so the last words are not cut off), then finalize() */
  handler.drain = () => pacer.drain()
  handler.finalize = () => {
    pacer.flush()
    setTarget({ content: visible() })
    // Streaming deck announced but never delivered → tear down the "Building the
    // slides…" state so the Studio doesn't spin forever, and tell the user why.
    if (deckStreamStarted && !deckDelivered) {
      setStreamingDeck?.(null)
      setDeckStudioId?.((id) => (id === 'streaming' ? null : id))
      if (deckFailMsg) onError?.(deckFailMsg)
    }
  }
  return handler
}

const NOTICE_RE = /(^|\n\n)⚠️ [^\n]*/g

/**
 * Did the turn fail (as opposed to finishing with a notice)? A thrown error
 * other than an abort always counts; stream `error` events count only when no
 * answer came with them (a truncation notice after half an answer is part of
 * the answer). Returns `{ error }` (the raw message) or null.
 */
export function detectTurnFailure({ thrown, streamErrors = [], text = '' }: {
  thrown?: { name?: string; message?: string } | null
  streamErrors?: string[]
  text?: string
}): { error: string } | null {
  if (thrown) return thrown.name === 'AbortError' ? null : { error: thrown.message || String(thrown) }
  if (!streamErrors.length) return null
  return stripNotices(text) ? null : { error: streamErrors[streamErrors.length - 1]! } // length checked above
}

/** The streamed answer without the inline `⚠️ …` notices the handler appends. */
export function stripNotices(text: string = ''): string {
  return text.replace(NOTICE_RE, '').trim()
}

const failedRow = ({ partial, model, error, retry }: { partial?: string; model?: string; error: string; retry: RetryRoute }): ChatMessage => ({ role: 'assistant', content: partial || '', model, local: true, error: { message: error, retry } })

/**
 * The thread after a failed turn, built on the server's copy of it (the reload
 * gives the stored rows their ids). `failure.route` is the route that failed:
 * - send: the prompt may or may not have been stored. Stored prompt → an error
 *   row after it (retry = continue); stored answer → that answer is marked
 *   (retry = regenerate); nothing stored → the local prompt comes back, then the
 *   error row (retry = send again, with the same files).
 * - continue: the error row goes after the unanswered prompt.
 * - regenerate: the regenerated message is marked (its old answer stays).
 */
export function reconcileFailedTurn(serverMessages: ChatMessage[] | null | undefined, failure: FailedTurn): ChatMessage[] {
  const list = serverMessages || []
  const { route, prompt, attachments, files, error, partial, model, messageId, knownIds } = failure
  // rows that existed before this turn never belong to it (a repeated prompt
  // must not mark the previous answer, or hide the new prompt)
  const known = new Set((knownIds || []).map(String))
  const isNew = (m: ChatMessage | undefined) => m && (m.id == null || !known.has(String(m.id)))
  const last = list[list.length - 1]
  const mark = (i: number, retry: RetryRoute) => list.map((m, j) => (j === i ? { ...m, error: { message: error, retry } } : m))
  if (route === 'regenerate') {
    const i = list.findIndex((m) => m.id === messageId)
    return i === -1 ? list : mark(i, { route: 'regenerate', messageId })
  }
  const prev = list[list.length - 2]
  if (last?.role === 'assistant' && last.id != null && isNew(last) && prev?.role === 'user' && (route === 'continue' || prev.content === prompt)) {
    return mark(list.length - 1, { route: 'regenerate', messageId: last.id })
  }
  if (route === 'continue' || (last?.role === 'user' && last.content === prompt && isNew(last))) {
    return [...list, failedRow({ partial, model, error, retry: { route: 'continue' } })]
  }
  return [
    ...list,
    { role: 'user', content: prompt, attachments, local: true },
    failedRow({ partial, model, error, retry: { route: 'send', prompt, files: files || [] } }),
  ]
}

/**
 * What Retry does for the failed row at `index`:
 * `{ route: 'send', prompt, files, keep }` / `{ route: 'continue', keep }` —
 * keep the first `keep` rows, drop the failed ones, run the route — or
 * `{ route: 'regenerate', messageId }`. null when the row did not fail.
 */
export function retryPlan(messages: ChatMessage[] | null | undefined, index: number): RetryPlan | null {
  const retry = messages?.[index]?.error?.retry
  if (!retry) return null
  if (retry.route === 'regenerate') return { route: 'regenerate', messageId: retry.messageId }
  if (retry.route === 'continue') return { route: 'continue', keep: index }
  return { route: 'send', prompt: retry.prompt, files: retry.files || [], keep: Math.max(0, index - 1) }
}

/**
 * The turn actions. `s` = useSessions(), `cfg` = useSettingsState(),
 * `studios` = useStudios(); `notifyError` shows a friendly toast.
 */
interface UseTurnStreamArgs {
  s: SessionsState
  cfg: SettingsState
  studios: StudiosState
  notifyError: (err: unknown) => void
  pushToast: ToastsState['pushToast']
  t: Translate
  uiLang: string
  /** the name the assistant answers under (the branded one while branding is on); the desktop notification carries it */
  assistantName?: string
  /** the user left a chat whose turn goes on in the background (the sidebar starts watching it for its dot) */
  onBackground?: (chatId: Id | null, newChat?: NewChatRow | null) => void
  /** the turn the user left ended and this tab saw it on its own stream (a stream that was not dropped: the production path reads the end from the unread list) */
  onBackgroundEnd?: (chatId: Id | null) => void
}

/** waits between the retries of a failed cancel (ms) */
const STOP_RETRY_MS = [1000, 2000]
/** a Stop clicked before the run id exists looks for the run this often (ms), this many times */
const STOP_CHASE_MS = 1000
const STOP_CHASE_TRIES = 15
/** a Stop with no run frame and no run on the chat for this long (ms of chase) ends in an honest "could not be confirmed" state; counted from the waits, not the wall clock */
export const STOP_CONFIRM_MS = 30_000

const browserTimeZone = (): string | undefined => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined
  } catch {
    return undefined
  }
}

export function useTurnStream({ s, cfg, studios, notifyError, pushToast, t, uiLang, assistantName: brandedName, onBackground, onBackgroundEnd }: UseTurnStreamArgs) {
  const abortRef = useRef<AbortController | null>(null)
  // The turns this tab let go of when the user left their chat (bg-turns): the turn goes on in the server, nothing of it may touch the screen
  // any more (its frames, its final reload), and the run is told it was left behind (the unread dot) as soon as its id is known.
  const detachedRef = useRef(new WeakSet<AbortController>())
  const detachChatRef = useRef(new WeakMap<AbortController, Id | null>())
  const releasedRef = useRef(new WeakSet<AbortController>()) // the run was told it was left behind (once)
  // the sidebar row a NEW chat gets, kept on its turn from the first message: if the chat is left before the server announced it, the row is made from this
  const newChatRowRef = useRef(new WeakMap<AbortController, NewChatRow>())
  const endedRef = useRef(new WeakSet<AbortController>()) // the end of the left turn was reported (once)
  // A Stop is an order to end the run, never to keep it going in the background. `stopsRef`: the runs a Stop was sent for (false = sent, true = the
  // server confirmed it). `stopOnRunRef`: turns left while their Stop was still waiting for the run id (the cancel goes out the moment it arrives).
  const stopsRef = useRef(new Map<string, boolean>())
  const stopOnRunRef = useRef(new WeakSet<AbortController>())
  // the run of the turn on screen (set by its `run` frame): what Stop cancels and what a tab coming back re-attaches to
  const runIdRef = useRef<string | null>(null)
  // Stop before the run id is known (the `run` frame has not arrived): the request is remembered and sent the moment the id is. `sawFrameRef`
  // tells the legacy runner (frames with no `run` first: dropping the connection IS the stop) from a run that has not announced itself yet.
  const stopPendingRef = useRef(false)
  const stopBusyRef = useRef(false)
  const sawFrameRef = useRef(false)
  // the POST connection of the turn (dropped on a visibilitychange, the turn goes on) and the armed re-attach of the follower
  const legRef = useRef<AbortController | null>(null)
  const kickRef = useRef<{ current: (() => void) | null }>({ current: null })
  // the handler of the turn on screen: Stop freezes its paced reveal
  const handlerRef = useRef<ReturnType<typeof makeSSEHandler> | null>(null)
  // the chat whose last run ended `interrupted` (the server stopped before it finished): ChatView offers Continue
  const [interruptedId, setInterruptedId] = useState<Id | null>(null)
  // the chat whose Stop could not be confirmed (no run ever announced): the screen says so, the answer may still land on the server
  const [unconfirmedId, setUnconfirmedId] = useState<Id | null>(null)
  // the turns whose Stop gave up: their late frames touch nothing (a `run` one still sends the cancel), and their end reloads nothing
  const abandonedRef = useRef(new WeakSet<object>())
  // live copies for the callbacks that outlive a render (the probe, the visibility listener, the end of a turn)
  const currentIdRef = useRef<Id | null>(null)
  const streamingRef = useRef(false)
  const { currentId, streaming, setStreaming, setMessages, messagesRef, stickToBottomRef, setCurrentId, setSessions, loadSessions, systemPrompt, enabledTools, setInput, setFiles } = s
  currentIdRef.current = currentId
  streamingRef.current = streaming
  const { imageModel, responseLang, notify } = cfg
  const assistantName = brandedName || 'AI Prism' // the branded name while branding is on (the caller reads it): the notification says who answered
  // the agents mentioned in the last message sent, and the chat they belong to ('new' until the server names the chat of a first message):
  // regenerate and continue repeat them, in that chat only
  const mentionedRef = useRef<{ keys: string[]; forId: Id | 'new' }>({ keys: [], forId: 'new' })
  const mentionedNow = (): string[] => {
    const m = mentionedRef.current
    const here = currentIdRef.current
    if (m.forId === 'new' && here != null) m.forId = here // the first message's chat now has an id
    return m.forId === 'new' || m.forId === here ? m.keys : []
  }
  // 'auto' is sent only while routing is available; otherwise the catalog default (the admin may turn it off under an open chat)
  const model = resolveChatModel(cfg.model, cfg.routing, cfg.models)
  const { setDeckStudioId, setStreamingDeck } = studios
  // `reasoning_effort` is a getter on purpose: the send/regenerate/continue callbacks are memoized on
  // other deps, and the effort lives in a store, so it must be read when the body is serialized.
  const turnBody = {
    model,
    imageModel: imageModel || undefined,
    systemPrompt,
    responseLang,
    uiLang,
    // the browser's IANA zone: the default of a scheduled-task proposal (chat, continue and regenerate all carry it; the server drops an invalid one)
    tz: browserTimeZone(),
    enabledTools,
    // the agents mentioned with `@` in the last message sent: chat, continue and regenerate all carry them, so the same tools are offered
    get mentionedAgents() {
      return mentionedNow()
    },
    get reasoning_effort() {
      return reasoningEffortFor(cfg.models, model)
    },
  }

  const handlerFor = (rawTarget: SetTarget, ctrl: AbortController, extra: Pick<SSEHandlerArgs, 'onMeta' | 'onTitle'> = {}) => {
    // a turn that was let go writes nowhere: its target row is no longer the one on screen
    const setTarget: SetTarget = (patch) => {
      if (!detachedRef.current.has(ctrl)) rawTarget(patch)
    }
    return makeSSEHandler({ setTarget, accRef: { value: '' }, onError: (e) => (isRefusalCode(e) ? undefined : notifyError(e)) /* an archive refusal is explained in the thread; no second, generic toast */, setDeckStudioId, setStreamingDeck, deckFailMsg: t('message.deck.failed'), errorText: (e) => refusalText(t, e), ...extra })
  }

  // Runs one turn's connection and, when it drops before the turn's own `done` (a network blip, a dropped tab, a server that restarted), keeps
  // following the run from the last seq seen: the turn runs on the server, the connection is only how we watch it. Resolves to what finishTurn
  // calls `thrown`: null when the turn ended (whichever way), an Error for a failure to show.
  //   start(onFrame, signal) opens the POST of the route; `resume` skips it and attaches to a run that is already going (a reload).
  const driveTurn = async (
    handler: ReturnType<typeof makeSSEHandler>,
    ctrl: AbortController,
    { start, resume }: { start?: (onFrame: OnFrame, signal: AbortSignal) => Promise<void>; resume?: { runId: string } }
  ): Promise<Error | null> => {
    const tracker = createRunTracker()
    handlerRef.current = handler
    if (resume) {
      tracker.runId = resume.runId
      handler.markReplay() // the run is replayed from its start
    }
    runIdRef.current = tracker.runId
    stopPendingRef.current = false
    sawFrameRef.current = false
    setInterruptedId(null)
    setUnconfirmedId(null)
    const onFrame: OnFrame = (ev, id) => {
      if (!tracker.onFrame(ev, id)) return // a replayed seq
      if (abandonedRef.current.has(handler)) {
        // the Stop gave up on this turn and the screen moved on: a run announced this late is still cancelled, nothing else is applied
        if (tracker.runId && (ev as { type?: string }).type === 'run') void cancelDetachedRun(tracker.runId) // never cancelRun: its 404 path would abort the turn on screen now
        return
      }
      // The user left this chat: nothing of this turn may touch the screen or the refs of the turn on screen now. If the run had not announced itself
      // yet, it is told it was left behind the moment its id is known (the connection is let go; the run goes on without us). A stream that is still
      // open (not dropped: the legacy runner, a shim) may deliver the turn's own end: that is the turn finishing in the background.
      if (detachedRef.current.has(ctrl)) {
        if (tracker.runId) releaseToBackground(ctrl, tracker.runId)
        if (ev.type === 'done' || ev.type === 'run_end') endedInBackground(ctrl)
        return
      }
      sawFrameRef.current = true
      if (tracker.runId) runIdRef.current = tracker.runId
      if (stopPendingRef.current && tracker.runId) {
        stopPendingRef.current = false
        // the id just arrived: the Stop clicked before it goes out now. A frame without one (`meta`) changes nothing: the lookup running since the
        // click takes the chat id from it, and a legacy run (no run frame ever) ends that lookup by its own cutoff.
        void cancelRun(tracker.runId!)
      }
      handler(ev as RawStreamEvent)
    }
    let thrown: Error | null = null
    if (start) {
      const leg = new AbortController()
      const onUserAbort = () => leg.abort()
      ctrl.signal.addEventListener('abort', onUserAbort, { once: true })
      legRef.current = leg
      try {
        await start(onFrame, leg.signal)
      } catch (e) {
        thrown = e as Error
      } finally {
        ctrl.signal.removeEventListener('abort', onUserAbort)
        legRef.current = null
      }
    }
    if (ctrl.signal.aborted) return thrown // the user's own abort (a turn that never got a run, or the legacy runner)
    // an HTTP answer (409 busy, 429 limit, 5xx before the stream) is a refusal to show; anything else with a run behind it is a dropped connection
    const refused = thrown != null && (thrown as { status?: number }).status != null
    if (tracker.runId && !tracker.done && !refused) {
      const end = await followRun(
        { attach: (...a: Parameters<typeof streamTurnEvents>) => (handler.markReplay(), streamTurnEvents(...a)), sleep: (ms, signal) => new Promise<void>((r) => { const h = setTimeout(r, ms); signal.addEventListener('abort', () => { clearTimeout(h); r() }, { once: true }) }) },
        { runId: tracker.runId, after: tracker.lastSeq, onFrame, signal: ctrl.signal, kick: kickRef.current }
      )
      thrown = null
      if (end.status === 'interrupted') setInterruptedId(currentIdRef.current)
      else if (end.status === 'unreachable') thrown = new Error(t('turn.unreachable'))
    }
    return thrown
  }
  // shared tail of the three routes: paint the last tokens, reload the thread
  // (server ids, blocks, variants) and, if the turn failed, rebuild the failure
  // on top of the reloaded thread
  const finishTurn = async (
    handler: ReturnType<typeof makeSSEHandler>,
    { ctrl, thrown, sessionId, failure, beforeReload }: {
      ctrl: AbortController
      thrown: Error | null
      sessionId: Id | null | (() => Id | null)
      failure: TurnFailure
      beforeReload?: () => Promise<void>
    }
  ) => {
    // let go of when the user left the chat: the screen belongs to another chat now, and the turn's own end is read from the server when its chat is opened
    if (detachedRef.current.has(ctrl)) return
    const knownIds = failure.knownIds
    if (abandonedRef.current.has(handler)) return // the Stop gave up on it: the screen is past this turn; the persisted thread is read when the chat is opened
    await handler.drain()
    if (detachedRef.current.has(ctrl) || abandonedRef.current.has(handler)) return // the user left or gave up while the last words were typed
    handler.finalize()
    setStreaming(false)
    abortRef.current = null
    runIdRef.current = null
    stopPendingRef.current = false
    await beforeReload?.()
    const failed = detectTurnFailure({ thrown, streamErrors: handler.streamErrors, text: handler.text() })
    const id = typeof sessionId === 'function' ? sessionId() : sessionId
    let reloaded: ChatMessage[] | null = null
    if (id) {
      try {
        reloaded = (await getJSON<{ messages: ChatMessage[] }>(`/api/sessions/${id}/messages`)).messages
      } catch (e) {
        if (!failed) notifyError(e)
      }
    }
    if (failed) {
      setMessages((prev) => {
        // no reload (a new chat that failed before it got an id, or the reload
        // failed too): the thread is what we showed, minus the rows this turn
        // appended (send: prompt + bubble; continue: bubble)
        const drop = ({ send: 2, continue: 1 } as Record<string, number>)[failure.route] || 0
        const base = reloaded || prev.slice(0, prev.length - drop).map((m) => (m.streaming ? { ...m, streaming: false } : m))
        if (failure.route === 'regenerate' && !base.some((m) => m.id === failure.messageId)) notifyError(failed.error)
        return reconcileFailedTurn(base, { ...failure, knownIds, error: failed.error, partial: stripNotices(handler.text()), model })
      })
    } else if (reloaded) {
      setMessages(reloaded)
    } else {
      setMessages((prev) => prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)))
    }
  }

  // /compactar: fold the conversation so far into a summary (server/domains/chat/compaction.ts).
  // Not a turn: no message is sent to the model; the divider appears in the thread.
  const compactCurrentConversation = useCallback(
    async (instructions: string = '') => {
      if (!currentId) return pushToast(t('compaction.nothingYet'))
      try {
        const r = await postJSON<{ compaction: Parameters<typeof insertCompactionDivider>[1] }>(`/api/sessions/${currentId}/compact`, { model, instructions })
        // cast: the helper reads `id` of every row, and rows still streaming have none (undefined never matches)
        setMessages((prev) => insertCompactionDivider(prev as (ChatMessage & { id: Id })[], r.compaction))
        pushToast(t('compaction.done'))
      } catch (e) {
        if ((e as Error).message === 'nothing_to_compact') pushToast(t('compaction.nothingToCompact'))
        else pushToast({ message: t('compaction.failed'), detail: (e as Error).message, tone: 'error' })
      }
    },
    [currentId, model, pushToast, t, setMessages]
  )

  // core: send a turn, stream the answer, resolve with final text (for voice)
  const sendMessage = useCallback(
    async (text: string, fileList: File[] = [], { keepDraft = false, skills, skillModes, agents }: { keepDraft?: boolean; skills?: (string | number)[]; skillModes?: Record<string, string>; agents?: string[] } = {}): Promise<string> => {
      mentionedRef.current = { keys: agents ?? [], forId: currentId ?? 'new' }
      const prompt = (text || '').trim()
      if ((!prompt && fileList.length === 0) || streaming) return ''
      const compactInstructions = fileList.length === 0 ? parseCompactCommand(prompt) : null
      if (compactInstructions !== null) {
        setInput('')
        await compactCurrentConversation(compactInstructions)
        return ''
      }
      // the ORIGINAL filenames are what the user sees (chunking is an
      // implementation detail); keep them for the attachment chips
      const attachments = fileList.length ? JSON.stringify(attachmentManifest(fileList)) : null
      const userMsg: ChatMessage = { role: 'user', content: prompt, attachments }
      const asstMsg: ChatMessage = { role: 'assistant', content: '', model, streaming: true }
      const knownIds = messagesRef.current.filter((m) => m.id != null).map((m) => m.id) as Id[] // filtered non-null above
      // sending a message is an explicit "take me to the conversation tail"
      stickToBottomRef.current = true
      setMessages((prev) => [...prev, userMsg, asstMsg])
      // a Retry must not wipe what the user started typing meanwhile
      if (!keepDraft) {
        setInput('')
        setFiles([])
      }
      setStreaming(true)

      const ctrl = new AbortController()
      abortRef.current = ctrl
      let createdId: Id | null = null

      // patch the last message (the streaming assistant bubble)
      const setLast: SetTarget = (patch) =>
        setMessages((prev) => {
          const next = [...prev]
          const last = next[next.length - 1]! // the bubble appended above
          next[next.length - 1] = typeof patch === 'function' ? patch(last) : { ...last, ...patch }
          return next
        })

      // Long audio/video (1h+ meetings) exceeds the per-request media cap, so
      // oversized recordings are segmented in the browser into sub-cap WAV
      // chunks (Web Audio API — no server ffmpeg) before upload; each chunk is
      // transcribed in order by the multimodal model. Small media/video within
      // budget and non-media files pass through untouched. Progress surfaces in
      // the assistant bubble's thinking hint so a long segmentation isn't silent.
      let uploadFiles = fileList
      try {
        uploadFiles = await prepareMediaFiles(fileList, ({ name, done, total }) =>
          setLast({ reasoning: t('composer.segmenting', { name, done, total }) })
        )
      } catch {
        uploadFiles = fileList // any failure → send originals; server notes limits
      }

      const fd = new FormData()
      // `ephemeral` is read by the server only when this message creates the chat (W3-6)
      const startsTemporary = !currentId && s.pendingEphemeral === true
      // `projectId` too: a new chat started from a project's "new chat" lives in that project (W3-2).
      // A temporary chat can never be in a project, so it never carries one.
      const inProject = !currentId && !startsTemporary && s.pendingProjectId ? { projectId: s.pendingProjectId } : {}
      // a new chat that is not temporary will be listed: the row it gets is known now, in case the user leaves before the server announces it
      if (!currentId && !startsTemporary) {
        newChatRowRef.current.set(ctrl, { title: provisionalTitle(prompt, fileList.map((f) => f.name)), model, system_prompt: systemPrompt, enabled_tools: enabledTools, ephemeral: false, project_id: inProject.projectId ?? null })
      }
      // aligned with the `files` parts (after any media chunking): which archives are a packed folder and which a ZIP the user picked
      const origins = uploadFiles.map((f) => (/\.zip$/i.test(f.name) ? bundleOriginOf(f) ?? 'zip' : null))
      const bundleOrigin = origins.some(Boolean) ? { bundleOrigin: origins } : {}
      fd.append('payload', JSON.stringify({ sessionId: currentId, ...(startsTemporary ? { ephemeral: true } : {}), ...inProject, ...bundleOrigin, ...(skills?.length ? { skills } : {}), ...(!currentId && skillModes && Object.keys(skillModes).length ? { skillModes } : {}), ...turnBody, prompt }))
      for (const f of uploadFiles) fd.append('files', f)

      const handler = handlerFor(setLast, ctrl, {
        onMeta: (ev) => {
          createdId = ev.sessionId
          if (detachedRef.current.has(ctrl)) return // the user already left: the screen is another chat's
          if (ev.isNew) {
            if (startsTemporary) s.markTemporary?.(ev.sessionId)
            // the chat is listed now, under its provisional title; the title event renames this same row
            else if (ev.title) setSessions((prev) => withNewSession(prev, { id: ev.sessionId, title: ev.title, model, system_prompt: systemPrompt, enabled_tools: enabledTools, ephemeral: false, project_id: inProject.projectId ?? null }))
            s.clearPendingProject?.()
            setCurrentId(ev.sessionId)
            // gives the freshly-created session a URL without adding a
            // back-button entry — the user didn't "navigate" here, the
            // page they're already looking at just now has an id
            replaceHash('#/chat/' + ev.sessionId)
          }
        },
        onTitle: (ev) => setSessions((prev) => prev.map((x) => (x.id === ev.sessionId ? { ...x, title: ev.title } : x))),
      })
      const thrown = await driveTurn(handler, ctrl, { start: (onFrame, signal) => streamChat(fd, onFrame, signal) })
      // reload the thread so the just-streamed user + assistant rows pick up
      // their server-assigned ids (and blocks/tool_calls/variants). Without
      // this, the locally-appended messages have no id, so a later edit/
      // regenerate would POST to /messages/undefined/* — the server then
      // queries `WHERE id = 'undefined'` and Postgres throws
      // "invalid input syntax for type bigint".
      await finishTurn(handler, {
        ctrl,
        thrown,
        sessionId: () => createdId || currentId,
        failure: { route: 'send', prompt, attachments, files: fileList, knownIds },
        beforeReload: async () => {
          notifyTurnDone(notify, t, assistantName)
          await loadSessions()
          if (createdId) setCurrentId((c) => c || createdId)
        },
      })
      return handler.text()
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentId, s.pendingEphemeral, s.markTemporary, model, imageModel, systemPrompt, responseLang, uiLang, enabledTools, notify, streaming, loadSessions, compactCurrentConversation]
  )

  // Regenerates one assistant turn in place: the slot keeps its position in
  // the thread, the old answer becomes a browsable version instead of being
  // discarded, and a follow-up reload picks up the server-assigned id +
  // full variants list (simpler and less error-prone than reconstructing it
  // client-side from SSE events alone).
  const regenerateMessage = useCallback(
    async (messageId: Id) => {
      if (streaming || !currentId) return
      if (!messagesRef.current.some((m) => m.id === messageId)) return
      const setTarget: SetTarget = (patch) =>
        setMessages((prev) => {
          const i = prev.findIndex((m) => m.id === messageId)
          if (i === -1) return prev
          const next = [...prev]
          next[i] = typeof patch === 'function' ? patch(next[i]!) : { ...next[i]!, ...patch } // i is in range
          return next
        })
      // the new variant gets its own sources: the previous answer's registry must not linger
      setTarget((m) => {
        const next: WithSources = { ...m, content: '', blocks: undefined, toolCalls: undefined, activeSkills: undefined, reasoning: undefined, error: undefined, streaming: true, sources: undefined }
        return next
      })
      setStreaming(true)
      const ctrl = new AbortController()
      abortRef.current = ctrl
      const handler = handlerFor(setTarget, ctrl)
      const thrown = await driveTurn(handler, ctrl, { start: (onFrame, signal) => streamRegenerate(currentId, messageId, turnBody, onFrame, signal) })
      await finishTurn(handler, { ctrl, thrown, sessionId: currentId, failure: { route: 'regenerate', messageId } })
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentId, model, imageModel, systemPrompt, responseLang, uiLang, enabledTools, streaming, notifyError]
  )

  // Recovery for a session that ends on an unanswered user message (server
  // crashed / token expired mid-turn, so the assistant reply was never
  // created). There's no assistant bubble to regenerate, so this appends a
  // fresh streaming one and asks the server to produce the missing reply.
  const continueMessage = useCallback(async () => {
    if (streaming || !currentId) return
    const knownIds = messagesRef.current.filter((m) => m.id != null).map((m) => m.id) as Id[] // filtered non-null above
    stickToBottomRef.current = true
    setMessages((prev) => [...prev, { role: 'assistant', content: '', model, streaming: true }])
    setStreaming(true)
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const setLast: SetTarget = (patch) =>
      setMessages((prev) => {
        const next = [...prev]
        const last = next[next.length - 1]! // the bubble appended above
        next[next.length - 1] = typeof patch === 'function' ? patch(last) : { ...last, ...patch }
        return next
      })
    const handler = handlerFor(setLast, ctrl)
    const thrown = await driveTurn(handler, ctrl, { start: (onFrame, signal) => streamContinue(currentId, turnBody, onFrame, signal) })
    await finishTurn(handler, { ctrl, thrown, sessionId: currentId, failure: { route: 'continue', knownIds } })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId, model, imageModel, systemPrompt, responseLang, uiLang, enabledTools, streaming, notifyError])

  // Browses to a stored variant without regenerating — persists the choice
  // server-side so it's what a new message (or a session reload) continues from.
  const switchVariant = useCallback(
    async (messageId: Id, targetId: Id) => {
      if (streaming) return
      setMessages((prev) => {
        const i = prev.findIndex((m) => m.id === messageId)
        if (i === -1) return prev
        const variant = prev[i]!.variants?.find((v) => v.id === targetId) // i is in range
        if (!variant) return prev
        const next = [...prev]
        next[i] = { ...variant, variants: prev[i]!.variants }
        return next
      })
      try {
        await patchJSON(`/api/messages/${targetId}/activate`, {})
      } catch (e) {
        notifyError(e)
      }
    },
    [streaming, notifyError, setMessages]
  )

  // Edits a previously-sent prompt, then regenerates whatever assistant reply
  // followed it — the regenerate call's own refetch picks up both the edited
  // prompt's variants and the new answer in one go.
  const editUserMessage = useCallback(
    async (messageId: Id | null | undefined, newText: string) => {
      if (streaming || !currentId || messageId == null) return
      const idx = messagesRef.current.findIndex((m) => m.id === messageId)
      if (idx === -1) return
      const nextMsg = messagesRef.current[idx + 1]
      try {
        const r = await postJSON<{ id: Id }>(`/api/sessions/${currentId}/messages/${messageId}/edit`, { content: newText })
        setMessages((prev) => {
          const next = [...prev]
          const i = next.findIndex((m) => m.id === messageId)
          if (i !== -1) next[i] = { ...next[i]!, id: r.id, content: newText }
          return next
        })
        if (nextMsg?.role === 'assistant') await regenerateMessage(nextMsg.id as Id) // a stored assistant row has an id
      } catch (e) {
        notifyError(e)
      }
    },
    [currentId, streaming, notifyError, regenerateMessage, setMessages, messagesRef]
  )

  // Deck-questions answers: persist them into the block (so the box shows the
  // history on reload and stays editable), then either send the follow-up as a
  // new turn (first submit) or, when editing an already-answered box, edit the
  // follow-up user message and regenerate — reusing the existing edit flow.
  const submitQuestionAnswers = useCallback(
    async (text: string, { msgId, answers, isEdit }: { msgId?: Id | null; answers?: unknown; isEdit?: boolean } = {}) => {
      // persist answers into the block (best-effort — the turn still proceeds)
      let updatedBlocks: unknown[] | null = null
      if (msgId != null && currentId) {
        try {
          const r = await postJSON<{ blocks: unknown[] }>(`/api/sessions/${currentId}/messages/${msgId}/question-answers`, { answers })
          updatedBlocks = r.blocks
        } catch (e) {
          notifyError(e)
        }
      }
      if (updatedBlocks) setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, blocks: updatedBlocks } : m)))
      if (isEdit) {
        // find the follow-up user message right after this block's message and
        // edit it → that regenerates the assistant turn built from the answers
        const idx = messagesRef.current.findIndex((m) => m.id === msgId)
        const followUp = idx >= 0 ? messagesRef.current.slice(idx + 1).find((m) => m.role === 'user') : null
        if (followUp) await editUserMessage(followUp.id, text)
        else await sendMessage(text, []) // no follow-up existed yet — just send
      } else {
        await sendMessage(text, [])
      }
    },
    [currentId, notifyError, editUserMessage, sendMessage, setMessages, messagesRef]
  )

  // Retry on an inline turn error (ChatView): drop the failed rows, run the
  // route that failed again (see retryPlan).
  const retryTurn = useCallback(
    async (index: number) => {
      if (streaming) return
      const plan = retryPlan(messagesRef.current, index)
      if (!plan) return
      if (plan.route === 'regenerate') return regenerateMessage(plan.messageId)
      setMessages((prev) => prev.slice(0, plan.keep))
      if (plan.route === 'continue') return continueMessage()
      return sendMessage(plan.prompt, plan.files, { keepDraft: true })
    },
    [streaming, regenerateMessage, continueMessage, sendMessage, setMessages, messagesRef]
  )

  // Stop asks the server to end the run: it keeps the partial answer (with its "you stopped this reply" notice) and the stream ends by itself,
  // so the thread reloads to what was stored. The turn runs detached, so dropping our connection would NOT stop it: Stop never drops the stream
  // until the server has the cancel. A failed request is retried, then reported, and Stop stays on screen (click again). Only a run the server
  // no longer knows (404), or the legacy runner (no run at all), ends by dropping the connection.
  // The user opened another chat (or a new one) while this turn streams: the turn keeps running on the server and this tab stops watching it.
  // The run is told it was left behind (so its end becomes an unread dot) and the connection is dropped; an explicit Stop is the only abort.
  function releaseToBackground(ctrl: AbortController, runId: string) {
    if (releasedRef.current.has(ctrl)) return
    releasedRef.current.add(ctrl)
    // a Stop was sent (or was waiting for this id): the run ends, it is not left behind: no mark, no dot, no alert, and the end is not news
    const stop = stopsRef.current.get(runId)
    if (stop !== undefined || stopOnRunRef.current.has(ctrl)) {
      endedRef.current.add(ctrl)
      if (stop === true) ctrl.abort()
      else void cancelDetachedRun(runId).finally(() => ctrl.abort())
      return
    }
    const chat = detachChatRef.current.get(ctrl) ?? null
    void backgroundTurn(runId).catch(() => undefined) // a failed mark only loses the dot: the answer is stored either way
    onBackground?.(chat, chat == null ? newChatRowRef.current.get(ctrl) ?? null : null)
    ctrl.abort()
  }
  // The left turn finished and this tab saw it: one report per turn (the unread list reports the same end, and whoever comes second finds it done).
  function endedInBackground(ctrl: AbortController) {
    if (endedRef.current.has(ctrl)) return
    endedRef.current.add(ctrl)
    onBackgroundEnd?.(detachChatRef.current.get(ctrl) ?? null)
  }
  const leaveTurn = () => {
    const ctrl = abortRef.current
    if (!ctrl || !streamingRef.current) return
    detachedRef.current.add(ctrl)
    detachChatRef.current.set(ctrl, currentIdRef.current)
    const runId = runIdRef.current
    if (stopPendingRef.current && !runId) stopOnRunRef.current.add(ctrl) // the Stop is not lost by leaving: it goes out when the run id arrives
    abortRef.current = null
    runIdRef.current = null
    stopPendingRef.current = false
    legRef.current = null
    streamingRef.current = false
    setStreaming(false)
    setInterruptedId(null)
    // the live deck of that turn is not this chat's any more
    setStreamingDeck?.(null)
    setDeckStudioId?.((id) => (id === 'streaming' ? null : id))
    if (runId) releaseToBackground(ctrl, runId)
    // no run id yet: the run frame has not arrived; onFrame lets go the moment it does (a legacy runner never sends one: its turn then ends on its own)
  }
  s.leavingTurnRef.current = leaveTurn

  function hardStop() {
    abortRef.current?.abort()
    setStreaming(false)
  }
  // The Stop of a run that is NOT the turn on screen: the user left its chat, or the Stop gave up and the screen moved on. It goes straight to the
  // server with the same retries and never touches the turn on screen (no hardStop, no abort of abortRef, no stopBusyRef): a 404 (not ours, swept) is
  // simply "nothing left to cancel". Only a cancel that fails every attempt is told to the user.
  async function cancelDetachedRun(runId: string) {
    if (!stopsRef.current.has(runId)) stopsRef.current.set(runId, false)
    for (let attempt = 0; ; attempt++) {
      try {
        await cancelTurn(runId)
        stopsRef.current.set(runId, true)
        return
      } catch (e) {
        if ((e as { status?: number }).status === 404) return void stopsRef.current.set(runId, true)
        if (attempt >= STOP_RETRY_MS.length) return notifyError(e)
        await new Promise<void>((r) => setTimeout(r, STOP_RETRY_MS[attempt]))
      }
    }
  }
  async function cancelRun(runId: string) {
    if (stopBusyRef.current) return
    stopBusyRef.current = true
    if (!stopsRef.current.has(runId)) stopsRef.current.set(runId, false)
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await cancelTurn(runId)
          stopsRef.current.set(runId, true)
          return // 202: the run ends by itself, the stream carries its end
        } catch (e) {
          if ((e as { status?: number }).status === 404) return hardStop() // not ours or swept: nothing left to cancel
          if (attempt >= STOP_RETRY_MS.length) return markStopRequested(false), notifyError(e)
          await new Promise<void>((r) => setTimeout(r, STOP_RETRY_MS[attempt]))
          if (runIdRef.current !== runId) return // the turn ended meanwhile
        }
      }
    } finally {
      stopBusyRef.current = false
    }
  }
  // Stop is on screen at once: the live turn's last tool-steps card reads "stopped" from the client's own cancel, not from the reloaded thread
  const markStopRequested = (on: boolean) =>
    setMessages((prev) => {
      const i = prev.length - 1
      const m = prev[i]
      if (!m || m.role !== 'assistant' || !m.streaming || Boolean(m.stopRequested) === on) return prev
      return prev.map((x, j) => (j === i ? { ...x, stopRequested: on } : x))
    })
  const stop = () => {
    handlerRef.current?.freeze() // what is on screen stays; the backlog is not typed out while the cancel goes
    markStopRequested(true)
    const runId = runIdRef.current
    if (runId) return void cancelRun(runId)
    if (sawFrameRef.current) return hardStop() // frames and no run id: the legacy runner
    // Nothing has arrived yet: the run may already exist on the server. Keep the stream attached (Stop stays on screen) and look for the run:
    // the `run` frame sends the cancel itself the moment it arrives, and the lookup does the same when the chat reports a running run. Only the
    // server's own word that there is NO run (204, the chat is accessible and has no running turn, for a while) lets go; a 404 (no access) ends the lookup but keeps the stream of the connection; a lookup that keeps
    // failing never does, because an accepted run that nobody watches keeps spending.
    if (stopPendingRef.current) return // already looking
    stopPendingRef.current = true
    const turnCtrl = abortRef.current
    const live = () => stopPendingRef.current && abortRef.current === turnCtrl // false once the frame came, the turn ended or another turn began
    void (async () => {
      let confirmedNone = 0
      let waited = 0
      while (live()) {
        // A NEW chat has no id yet. The server announces the run (`run` frame, which sends the cancel from onFrame) BEFORE `meta` (the chat id), so
        // nothing here may let go of the stream: wait for either frame, and read the id fresh every round (`meta` sets it). The stream ending with
        // no run clears the pending stop (finishTurn); frames with no run first mean the legacy runner (onFrame).
        const id = currentIdRef.current
        if (id != null) {
          try {
            const found = await lookupActiveTurn(id)
            if (!live()) return
            if (found === 'no_access') {
              // 404: the chat is gone or no longer accessible to us. That says nothing about the accepted run (it may still be live), so it is never
              // evidence of "no run": no cutoff, no hardStop, no cancel. Tell the user once and END the chase (no endless polling for a chat we
              // cannot read). The stream stays attached and the run state unknown; stopPending stays set so a `run` frame arriving later still
              // delivers the user's Stop, and the stream's own end (finishTurn) clears it.
              pushToast(t('turn.stopNoAccess'))
              return
            }
            const active = found === 'none' ? null : found
            if (active?.status === 'running') {
              stopPendingRef.current = false
              runIdRef.current = runIdRef.current || active.runId
              return void cancelRun(active.runId)
            }
            if (active) {
              // a run that already ended (interrupted, failed, cancelled): nothing to cancel, and the stream still open carries its end (run_end)
              // to driveTurn, which shows Continue for `interrupted`. Dropping the stream here would hide that state.
              stopPendingRef.current = false
              return
            }
            // 204: the chat has no run. Give it a few more looks (the run may still be starting). After them: frames came and none was a run =
            // the legacy runner, where dropping the connection IS the stop. NO frame at all = the request is still being admitted, a run may yet be
            // announced: dropping now would abandon it running unwatched and unstoppable, so the Stop stays pending (the `run` frame sends the cancel
            // the moment it arrives) and the lookup goes on, once a second, until it finds the run, the stream ends, another turn begins, or STOP_CONFIRM_MS pass.
            if (++confirmedNone >= STOP_CHASE_TRIES) {
              if (sawFrameRef.current) {
                stopPendingRef.current = false
                return hardStop()
              }
              if (waited >= STOP_CONFIRM_MS) return giveUpStop(turnCtrl)
            }
          } catch {
            confirmedNone = 0 // an unavailable lookup proves nothing: keep listening
          }
        }
        waited += STOP_CHASE_MS
        await new Promise<void>((r) => setTimeout(r, STOP_CHASE_MS))
      }
    })()
  }
  // The Stop found no run in STOP_CONFIRM_MS and no frame ever came: end in a terminal, honest state instead of waiting for ever. The Stop button
  // goes, the thinking row goes, and a notice says the stop could not be confirmed (the answer may still land: it shows when the chat is opened).
  // The connection is left to end by itself (a run announced late is still cancelled, see driveTurn); nothing it carries touches the screen.
  function giveUpStop(turnCtrl: AbortController | null) {
    if (!turnCtrl || abortRef.current !== turnCtrl) return
    const handler = handlerRef.current
    if (handler) {
      abandonedRef.current.add(handler)
      handler.freeze()
    }
    stopPendingRef.current = false
    abortRef.current = null
    runIdRef.current = null
    streamingRef.current = false
    setStreaming(false)
    setMessages((prev) => prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)))
    setUnconfirmedId(currentIdRef.current)
  }

  // Opening a chat (or reloading the page on it): is a run of this chat still going? Then the answer comes back (replayed from the start, so the
  // bubble is built once) and the turn completes as if it never left; a run that was cut off (`interrupted`) offers Continue.
  const loadingSession = s.loadingSession
  useEffect(() => {
    if (currentId == null || loadingSession || streamingRef.current) return undefined
    const id = currentId
    const probe = new AbortController()
    ;(async () => {
      let active
      try {
        active = await getActiveTurn(id, probe.signal)
      } catch {
        return // a failed probe is the old behaviour: the thread as stored
      }
      if (!active || probe.signal.aborted || streamingRef.current || String(currentIdRef.current) !== String(id)) return
      if (active.status === 'interrupted') return setInterruptedId(id)
      if (active.status !== 'running') return // failed / cancelled: whatever was kept is already in the thread
      const knownIds = messagesRef.current.filter((m) => m.id != null).map((m) => m.id) as Id[] // filtered non-null above
      stickToBottomRef.current = true
      setMessages((prev) => [...prev, { role: 'assistant', content: '', model, streaming: true }])
      setStreaming(true)
      streamingRef.current = true
      const ctrl = new AbortController()
      abortRef.current = ctrl
      const setLast: SetTarget = (patch) =>
        setMessages((prev) => {
          const next = [...prev]
          const last = next[next.length - 1]! // the bubble appended above
          next[next.length - 1] = typeof patch === 'function' ? patch(last) : { ...last, ...patch }
          return next
        })
      const handler = handlerFor(setLast, ctrl, { onTitle: (ev) => setSessions((prev) => prev.map((x) => (x.id === ev.sessionId ? { ...x, title: ev.title } : x))) })
      const thrown = await driveTurn(handler, ctrl, { resume: { runId: active.runId } })
      await finishTurn(handler, {
        ctrl,
        thrown,
        sessionId: id,
        failure: { route: 'continue', knownIds },
        beforeReload: async () => {
          notifyTurnDone(notify, t, assistantName)
          await loadSessions()
        },
      })
    })()
    return () => probe.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId, loadingSession])

  // A tab that comes back to the foreground re-attaches from the last seq: a backgrounded page may have lost its connection without being told.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || !streamingRef.current || !runIdRef.current) return
      if (kickRef.current.current) kickRef.current.current() // following: drop the connection and attach again at once
      else legRef.current?.abort() // still on the POST: drop it, driveTurn follows the run from the last seq
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])

  return { sendMessage, regenerateMessage, continueMessage, switchVariant, editUserMessage, submitQuestionAnswers, retryTurn, stop, compactCurrentConversation, interrupted: interruptedId != null && String(interruptedId) === String(currentId), stopUnconfirmed: unconfirmedId != null && String(unconfirmedId) === String(currentId) }
}

export type TurnActions = ReturnType<typeof useTurnStream>
