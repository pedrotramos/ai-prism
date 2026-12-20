import { Fragment, memo, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import * as Icon from './Icons.tsx'
import Logo from './Logo.tsx'
import BlockRenderer from './blocks/BlockRenderer.tsx'
import { BlockErrorBoundary } from '../app/ErrorBoundary.tsx'
import LoadingChip from './blocks/LoadingChip.tsx'
import Markdown from './message/Markdown.tsx'
import McpAppFrame from './McpAppFrame.tsx'
import ReasoningCard, { KIND_LABEL } from './message/ReasoningCard.tsx'
import type { StepToolCall } from './message/ReasoningCard.tsx'
import { ProviderMark } from './ProviderMark.tsx'
import SourceStrip from './message/SourceStrip.tsx'
import UncertaintyCard from './blocks/UncertaintyCard.tsx'
import { useShowConfidence } from '../lib/preferences.ts'
import { CitationsContext, liveNumbers, uncItemsFromBlocks } from './message/citationMarks.ts'
import type { CitationCtx, ClientSource } from './message/citationMarks.ts'
import { codeRanges, stripMarks } from '../../../shared/citations.ts'
import ThinkingIndicator from './message/ThinkingIndicator.tsx'
import NoticeCard from './message/NoticeCard.tsx'
import AgentAuthCard from './message/AgentAuthCard.tsx'
import ToolApprovalCard from './message/ToolApprovalCard.tsx'
import { pendingApprovals } from '../lib/toolApproval.ts'
import type { ToolApproval } from '../lib/toolApproval.ts'
import { authCardFor } from '../lib/a2aOauth.ts'
import ActionButton from './message/ActionButton.tsx'
import { getSpeakingId, subscribeSpeech } from '../lib/speech.ts'
import CopyButton from './message/CopyButton.tsx'
import { coerceAttachmentItems, splitTrailingNotice, showThinkingRow, showActionToolbar, groupSegments, toolKindCounts } from './message/logic.ts'
import BundleChip from './message/BundleChip.tsx'
import './message/message.css'
import { exportMessageToPdf } from '../pdfExport.ts'
import { useT, useI18n } from '../lib/i18n.tsx'
import { useAssistantName } from '../lib/branding.tsx'
import { localizedSkill } from '../lib/systemSkills.ts'
import { shortMessageDate } from '../lib/date.ts'
import RefusalNotices from './message/RefusalNotice.tsx'
import type { EditRefusal } from './studio/versionsLogic.ts'
import CostBadge, { fmtCost, estimateCost } from './CostBadge.tsx'
import { fmtExactUsd } from '../../../shared/costRecon.ts'
import { routeChipOf, routeChipLevel } from '../lib/modelRouting.ts'

// message/NoticeCard types its callbacks as optional (undefined); the row passes null when there is none (a runtime no-op).
type VoidFn = () => void

// A tool call as the chat row reads it (live from the SSE stream or persisted).
interface MessageToolCall {
  id?: string | number
  name?: string
  label?: string
  args?: Record<string, unknown> | null
  status?: string
  elapsedMs?: number | null
  durationMs?: number | null
  result?: unknown
  // MCP Apps (W4-5): the call declared a UI resource; the HTML itself never reaches the chat payload
  hasUi?: boolean
  uiServiceName?: string
  uiToolCallId?: string
  payloadHidden?: boolean
  uiCsp?: { connectDomains?: string[]; resourceDomains?: string[]; frameDomains?: string[] }
  // an agent call's { source, key, state, provider?, reason? } (agents-t11): what the "Autorizar" card reads
  meta?: unknown
  // C-06: a write MCP call waiting for the user's answer
  approval?: ToolApproval | null
}

// Rendered piece of an assistant message, in the order the text had them.
type Segment =
  | { kind: 'md'; text: string }
  | { kind: 'block'; block: MessageBlock }
  | { kind: 'toolcall'; tc: MessageToolCall }
  | { kind: 'loading'; blockType: string | null }

// The block shape is validated server-side; only `type` is read here.
interface MessageBlock {
  type?: string
  [key: string]: unknown
}

interface ActiveSkill {
  name?: string
  title?: string
  description?: string
  scope?: string
  system?: boolean
  /** a released Unity Catalog skill (SK2) */
  uc?: boolean
}

interface MessageUsage {
  prompt_tokens?: number
  completion_tokens?: number
  image_output_tokens?: number
  total_tokens?: number
}

// A row of the chat as the shell builds it (persisted or live).
interface MessageData {
  id: number // a local row that failed before the server stored it has none; callers guard with `msg.id != null`
  role: string
  content?: unknown
  toolCalls?: MessageToolCall[]
  tool_calls?: MessageToolCall[]
  blocks?: MessageBlock[]
  // the turn's source registry: live over SSE (`source`), persisted on the row after the turn
  sources?: ClientSource[]
  activeSkills?: ActiveSkill[]
  attachments?: unknown
  variants?: { id: number }[]
  model?: string
  prompt_tokens?: number
  completion_tokens?: number
  // what the server's ledger priced this answer at (cache discount included); absent on older messages
  cost_usd?: number | null
  /** the answer's whole turn (answer + that turn's overhead), its overhead alone, and the calls of the turn with no price; null = no ledger rows of the caller's */
  turn_cost_usd?: number | null
  turn_overhead_usd?: number | null
  turn_unpriced_calls?: number | null
  created_at?: string
  /** a stored answer of a turn the user stopped; the trailing ℹ️ notice marks the same */
  status?: string
  /** local: the user pressed Stop on this live turn */
  stopRequested?: boolean
  error?: string | { message?: string; prompt?: string } | null
  reasoning?: string
  media_processing?: { model?: string; files?: string[]; usage?: MessageUsage }
  intent_classify?: { model?: string; usage?: MessageUsage }
  // smart routing: the router's record, present for the owner only (see lib/modelRouting.ts routeChipOf)
  model_route?: unknown
  // versioning-v4: chat edits the server refused this turn, shown live until the stored answer replaces them
  refusals?: EditRefusal[]
  // the Unity Catalog skills this answer applied: the PINNED version (sha256 of the approved SKILL.md), persisted with the answer (SK2)
  uc_skills?: { id: number; name: string; title: string; sha256: string }[] | null
}

interface MessageModel {
  id: string
  label?: string
  provider?: string
  in?: number
  out?: number
}

interface MessageProps {
  msg: MessageData
  models: MessageModel[]
  onSpeak: (text: string, id?: string) => void
  /** the footer's figure, reconciled with the other footers of the chat (ChatView): they add up to the chat's total */
  costText?: string
  onRegenerate: (id: number) => void
  onRetry?: (msg: MessageData) => void
  onContinue?: (msg: MessageData) => void
  onSwitchVariant: (msgId: number, variantId: number) => void
  onEditUser?: (id: number, text: string) => void
  onOpenDeck?: (id: unknown) => void
  onOpenSpreadsheet?: (id: unknown) => void
  onOpenDocument?: (id: unknown) => void
  canRegenerate?: boolean
  streaming?: boolean
  isLatest?: boolean
  onSubmitAnswers?: (text: string, meta: { msgId?: string | number; answers: Record<string, string | string[]>; isEdit: boolean }) => Promise<unknown> | unknown
  author?: string | null
}

type Translate = (key: string, vars?: Record<string, unknown>) => string

const MARKER = '\n\n--- ANEXOS ---'
const FENCE_START = '```prism-block'
const PLACEHOLDER_RE = /\{\{(block:\d+|toolcall:[^}]+)\}\}/g

// {{block:N}} / {{toolcall:ID}} placeholders OUTSIDE code: inside a code span or fence they are the literal
// text the reader asked to see, never a structural reference.
function placeholderMatches(text: string): RegExpExecArray[] {
  if (!text.includes('{{')) return []
  const code = codeRanges(text)
  const out: RegExpExecArray[] = []
  const re = new RegExp(PLACEHOLDER_RE.source, 'g')
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const end = m.index + m[0].length
    if (!code.some(([a, b]) => m!.index < b && end > a)) out.push(m)
  }
  return out
}

function stripPlaceholders(text: string): string {
  let out = ''
  let at = 0
  for (const m of placeholderMatches(text)) {
    out += text.slice(at, m.index)
    at = m.index + m[0].length
  }
  return out + text.slice(at)
}

function stripAttachments(content: unknown): string {
  const s = typeof content === 'string' ? content : ''
  const i = s.indexOf(MARKER)
  return i >= 0 ? s.slice(0, i) : s
}

// Scans one prose chunk for a still-typing ```prism-block fence (only
// possible while streaming — resolved fences never appear raw, they're
// swapped for a {{block:N}} placeholder in one shot) and emits a loading
// chip in its place instead of the raw, meaningless JSON fence text.
// Sniffs the artifact kind out of a still-typing ```prism-block fence so the
// loading chip can name it precisely ("Preparando gráfico" vs "…apresentação").
// The fence body is partial JSON, so we can't JSON.parse it — a tolerant regex
// on the "type" field is enough, and we map deck→apresentação, chart→gráfico,
// etc. Falls back to the generic label when the type hasn't been emitted yet.
function sniffFenceKind(fenceText: string): string | null {
  const m = /"type"\s*:\s*"([a-z-]+)"/i.exec(fenceText)
  return m ? m[1]! : null
}

// Finds the end of the JSON object that starts at/after `from` by counting
// braces (respecting string literals + escapes), so a ``` inside the block's
// JSON (fenced code in a document's markdown) doesn't end the scan early — the
// same reason the server scans by balance. Returns the index just past the
// closing `}`, or -1 if the object isn't complete yet (still streaming).
function jsonObjectEnd(s: string, from: number): number {
  let i = from
  while (i < s.length && s[i] !== '{') i++
  if (i >= s.length) return -1
  let depth = 0
  let inStr = false
  let escaped = false
  for (; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) return i + 1
  }
  return -1
}

function pushProse(segments: Segment[], s: string, streaming?: boolean): void {
  if (!streaming) {
    if (s.trim()) segments.push({ kind: 'md', text: s })
    return
  }
  let i = 0
  const code = codeRanges(s)
  while (true) {
    let start = s.indexOf(FENCE_START, i)
    // a ```prism-block typed inside a longer outer fence is code, not a block in the making
    const nested = (at: number) => {
      const line = s.lastIndexOf('\n', at - 1) + 1
      return code.some(([a, b]) => a < line && at < b)
    }
    while (start !== -1 && nested(start)) start = s.indexOf(FENCE_START, start + 1)
    if (start === -1) {
      const tail = s.slice(i)
      if (tail.trim()) segments.push({ kind: 'md', text: tail })
      break
    }
    const before = s.slice(i, start)
    if (before.trim()) segments.push({ kind: 'md', text: before })
    // Locate the JSON object's real end by brace balance (``` -agnostic).
    const jsonEnd = jsonObjectEnd(s, start + FENCE_START.length)
    const fenceText = s.slice(start, jsonEnd === -1 ? undefined : jsonEnd)
    segments.push({ kind: 'loading', blockType: sniffFenceKind(fenceText) })
    if (jsonEnd === -1) break // JSON not closed yet — model is still typing it
    // skip past the JSON and an optional closing ``` fence
    let end = jsonEnd
    const tail = s.slice(end).match(/^[ \t]*\r?\n?```/)
    if (tail) end += tail[0].length
    // drop a stray run of JSON structural punctuation (e.g. an over-closing "]}")
    // the model sometimes appends after the fence — mirrors extractPrismBlocks so
    // it doesn't flash as prose while streaming.
    const orphan = s.slice(end).match(/^[ \t]*[\]})\s,]*[\]})][ \t]*(?=\r?\n|$)/)
    if (orphan) end += orphan[0].length
    i = end
  }
}

/**
 * Splits message text into an ordered list of renderable segments — markdown
 * prose, resolved chart/insight blocks, tool-call chips, and (while
 * streaming) loading chips right where the model is mid-way through emitting
 * a ```prism-block fence — so everything lands exactly where it happened in
 * the conversation instead of piling up in separate groups.
 *
 * Both `{{block:N}}` and `{{toolcall:ID}}` are inline position markers the
 * backend writes into `content` (mirrored client-side during live streaming
 * — see the `tool_call` SSE handler in App.jsx) — never shown to the model,
 * purely so this renderer can reconstruct the original order.
 */
function splitSegments(text: string, blocks: MessageBlock[] | undefined, toolCalls: MessageToolCall[] | undefined, streaming?: boolean): Segment[] {
  const segments: Segment[] = []
  let last = 0
  for (const m of placeholderMatches(text)) {
    pushProse(segments, text.slice(last, m.index), streaming)
    const [kind, ref] = m[1]!.split(':')
    if (kind === 'block') {
      const block = blocks?.[Number(ref)]
      if (block) segments.push({ kind: 'block', block })
    } else {
      const tc = toolCalls?.find((t) => String(t.id) === ref)
      if (tc) segments.push({ kind: 'toolcall', tc })
    }
    last = m.index + m[0].length
  }
  pushProse(segments, text.slice(last), streaming)
  return segments
}

// Which built-in artifact a turn is generating, from the active-skill names the
// router emits (see server SYSTEM_SKILLS). Used to turn a long, silent
// "Thinking…" into a purposeful "Designing your deck…" so a heavy generation
// (which streams no prose until the block is ready) never reads as frozen.
const BUILDING_LABEL: Record<string, string> = {
  'deck-generation': 'message.building.deck',
  'pptx-adjust': 'message.building.deck',
  'spreadsheet-generation': 'message.building.spreadsheet',
  'document-generation': 'message.building.document',
  'image-generation': 'message.building.image',
}
function buildingKeyFrom(activeSkills: ActiveSkill[] | undefined) {
  for (const sk of activeSkills || []) {
    if (BUILDING_LABEL[sk?.name as string]) return BUILDING_LABEL[sk.name as string]
  }
  return null
}

// the "Autorizar" cards of a message: its agent calls that ended auth_required for a provider, one per provider
function authCardsOf(toolCalls: MessageToolCall[] | undefined) {
  const seen = new Set<string>()
  const out: { card: NonNullable<ReturnType<typeof authCardFor>>; label?: string }[] = []
  for (const tc of toolCalls || []) {
    const card = authCardFor(tc)
    if (card && !seen.has(card.provider)) {
      seen.add(card.provider)
      out.push({ card, label: typeof tc.label === 'string' ? tc.label : undefined })
    }
  }
  return out
}

// `msg.error` (set by the shell on a failed /chat, /continue or /regenerate)
// is a string or { message, prompt }.
function errorInfo(error: MessageData['error']): { message: string; prompt: string | null } | null {
  if (!error) return null
  if (typeof error === 'string') return { message: error, prompt: null }
  return { message: error.message || String(error), prompt: error.prompt || null }
}

/**
 * One chat row. Props beyond the original set (all optional, wired by the
 * shell): `onRetry(msg)` re-runs a failed turn that has no server id yet,
 * `onContinue(msg)` continues a turn that stopped early. Without them, Retry
 * falls back to `onRegenerate(msg.id)` for persisted rows.
 */
function Message({ msg, models, costText, onSpeak, onRegenerate, onRetry, onContinue, onSwitchVariant, onEditUser, onOpenDeck, onOpenSpreadsheet, onOpenDocument, canRegenerate, streaming, isLatest, onSubmitAnswers, author }: MessageProps) {
  // useT() comes from i18n.jsx (untyped JS), which infers a one-argument `t`
  const t = useT() as Translate
  const assistantName = useAssistantName()
  // boolean selector: only the bubble being read re-renders when speech starts/stops
  const isSpeaking = () => getSpeakingId() === String(msg.id)
  const speaking = useSyncExternalStore(subscribeSpeech, isSpeaking, isSpeaking)
  const { locale } = useI18n()
  const isUser = msg.role === 'user'
  const text = stripAttachments(msg.content)
  // a trailing ⚠️/ℹ️ paragraph (truncation, stopped early, stream error)
  // becomes a notice card with its recovery action, not a line of prose
  const { body, notice } = isUser ? { body: text, notice: null } : splitTrailingNotice(text)
  const toolCalls = msg.toolCalls || msg.tool_calls
  const segments = isUser ? [] : splitSegments(body, msg.blocks, toolCalls, streaming)
  // the turn was cut short (the user's Stop, a time or round limit): the stored answer says so with a status or its trailing ℹ️ notice
  const stoppedEarly = Boolean(msg.stopRequested) || (!streaming && (msg.status === 'cancelled' || notice?.kind === 'stopped'))
  // what the chips, the strip and the uncertainty marks read: only sources this message really has
  const sources = useMemo(() => (Array.isArray(msg.sources) ? msg.sources.filter((s) => s && typeof s.id === 'string' && typeof s.title === 'string') : []), [msg.sources])
  const showConfidence = useShowConfidence()
  const citeCtx = useMemo<CitationCtx>(
    // the viewer's own preference: OFF drops the dotted highlight (a mark with no item renders as plain text)
    () => ({ sources, numbers: liveNumbers(isUser ? '' : body, sources), unc: showConfidence ? uncItemsFromBlocks(msg.blocks) : new Map() }),
    [sources, body, isUser, msg.blocks, showConfidence]
  )
  // which heavy artifact (if any) this turn is generating — turns a silent
  // "Thinking…" into a purposeful "Designing your deck…" during long generations
  const buildingKey = buildingKeyFrom(msg.activeSkills)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(text)
  const [actionsOpen, setActionsOpen] = useState(false)
  const exportRef = useRef<HTMLDivElement>(null)
  // legacy safety net: messages persisted before {{toolcall:ID}} markers
  // existed have tool calls but no matching marker in their content — show
  // those (only those) the old way, grouped above the answer
  const referencedToolCallIds = new Set(
    segments.filter((s): s is Extract<Segment, { kind: 'toolcall' }> => s.kind === 'toolcall').map((s) => s.tc.id)
  )
  const unreferencedToolCalls = (toolCalls || []).filter((tc) => !referencedToolCallIds.has(tc.id))
  // for copy/speak: plain prose only, placeholders (and any dangling live
  // fence) stripped since they're not meant to be read/copied literally
  // (cite marks go, a provisional value keeps its text: stripMarks)
  const plainText = stripMarks(stripPlaceholders(body).replace(/```prism-block[\s\S]*?(```|$)/g, '')).trim()
  const attachments = coerceAttachmentItems(msg.attachments)

  const variants = msg.variants
  const variantIndex = variants ? variants.findIndex((v) => v.id === msg.id) : -1
  const hasVariants = variants && variants.length > 1 && variantIndex !== -1

  const meta = models.find((m) => m.id === msg.model)
  // an answer the router picked (Auto): "Auto → model · level"; no record (live-share viewer, shadow, older answer) = the plain chip
  const routeChip = routeChipOf(msg)
  // "none" / absent / unknown effort = no segment at all (it is noise, and a raw i18n key when unlabeled)
  const chipLevel = routeChip ? routeChipLevel(routeChip.effort) : null
  const routedMeta = routeChip ? models.find((m) => m.id === routeChip.model) : undefined
  const pt = msg.prompt_tokens
  const ct = msg.completion_tokens
  // only estimate when the model actually has list prices — an uncurated,
  // unpriced endpoint has meta.in/out undefined, which would render "$NaN".
  // the ledger's own figure when the server stored one (same source as the sidebar and /cost); the list-price
  // estimate only for older messages
  // the whole turn when the ledger has it (what the chat's total adds up from); else the answer's own figure
  const turnCost = typeof msg.turn_cost_usd === 'number' ? msg.turn_cost_usd : null
  const cost = typeof msg.cost_usd === 'number' ? msg.cost_usd : estimateCost({ prompt_tokens: pt, completion_tokens: ct }, meta)

  if (isUser) {
    const commitEdit = () => {
      const trimmed = draft.trim()
      setEditing(false)
      if (trimmed && trimmed !== text) onEditUser!(msg.id, trimmed) // editing only starts when onEditUser exists
      else setDraft(text)
    }

    if (editing) {
      return (
        <div data-msg-role="user" className="flex justify-end animate-fade-in">
          <div className="max-w-[85%] md:max-w-[75%] w-full">
            <textarea
              autoFocus
              aria-label={t('common.edit')}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onFocus={(e) => e.target.setSelectionRange(e.target.value.length, e.target.value.length)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  commitEdit()
                }
                if (e.key === 'Escape') {
                  setEditing(false)
                  setDraft(text)
                }
              }}
              rows={Math.min(10, Math.max(2, draft.split('\n').length))}
              className="w-full rounded-modal rounded-br-badge bg-bubble-user px-4 py-2.5 text-reading leading-[1.55] border border-accent resize-none"
            />
            <div className="flex justify-end gap-2 mt-1.5">
              <button
                type="button"
                onClick={() => {
                  setEditing(false)
                  setDraft(text)
                }}
                className="tap-target text-label px-3 rounded-control hover:bg-surface-3 text-muted transition-colors duration-fast"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                onClick={commitEdit}
                className="tap-target text-label px-3 rounded-control bg-action text-on-action font-semibold hover:opacity-90 transition duration-fast"
              >
                {t('message.saveAndRegenerate')}
              </button>
            </div>
          </div>
        </div>
      )
    }

    const msgDate = shortMessageDate(msg.created_at, locale)

    return (
      <div data-msg-role="user" data-actions-open={actionsOpen} className="msg-row flex justify-end animate-fade-in">
        <div className="max-w-[85%]">
          {/* shared (project) chat: who sent it (sent_by); a legacy row has none */}
          {author && (
            <p data-msg-author className="mb-1 text-right text-caption font-medium text-muted truncate" title={author}>
              {author}
            </p>
          )}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 justify-end mb-1.5">
              {attachments.map((a, i) =>
                a.bundle ? (
                  <BundleChip key={i} item={a} />
                ) : (
                  <span key={i} className="inline-flex items-center gap-1 text-caption bg-surface-3 text-muted rounded-badge px-2 py-1 max-w-full">
                    <Icon.File size={12} className="shrink-0" /> <span className="truncate">{a.name}</span>
                  </span>
                )
              )}
            </div>
          )}
          <div
            data-msg-bubble
            // touch has no hover: a tap on the bubble reveals (or hides) its actions
            onPointerUp={(e) => {
              if (e.pointerType !== 'mouse') setActionsOpen((o) => !o)
            }}
            className="rounded-modal rounded-br-badge bg-bubble-user border border-border-soft px-4 py-2.5 text-reading leading-[1.55] whitespace-pre-wrap"
          >
            {text}
          </div>
          {/* Discreet action row UNDER the bubble: the date and actions reveal on
              hover or keyboard focus, and on touch after a tap on the bubble. */}
          <div data-msg-actions className="flex items-center justify-end gap-0.5 mt-1 text-caption text-faint">
            {msgDate && (
              <span className="msg-reveal mr-1" title={new Date(msg.created_at!).toLocaleString(locale)}>
                {msgDate}
              </span>
            )}
            {onEditUser && !streaming && (
              <ActionButton
                className="msg-reveal"
                label={t('common.edit')}
                onClick={() => {
                  setDraft(text)
                  setEditing(true)
                }}
              >
                <Icon.Pencil size={14} />
              </ActionButton>
            )}
            <CopyButton className="msg-reveal" text={text} label={t('message.copyPrompt')} />
          </div>
        </div>
      </div>
    )
  }

  const err = errorInfo(msg.error)
  // an empty, finished row (the request failed before any token arrived) gets
  // an inline notice instead of a bare avatar with dead actions
  const emptyRow = !streaming && !err && !notice && segments.length === 0 && unreferencedToolCalls.length === 0 && !msg.reasoning
  const retry = onRetry ? () => onRetry(msg) : canRegenerate && msg.id != null ? () => onRegenerate(msg.id) : null
  const cont = onContinue && !streaming ? () => onContinue(msg) : null
  const authCards = authCardsOf(toolCalls)
  const toolbar = showActionToolbar({ streaming, error: err || emptyRow, notice, plainText, segments })
  // the model / tokens / cost line stays on a failed partial answer (its spend
  // is real); only the actions go away
  const footer = !streaming && !emptyRow && Boolean(toolbar || meta || pt || ct)
  const last = segments[segments.length - 1]

  // the AI line under the mark: which tool families this turn used ("with 2 Genie Agents and Python")
  const kinds = toolKindCounts(toolCalls || [])
  const kindNames = kinds.map((k) => (k.kind === 'genie' && k.count > 1 ? t('message.kind.genie.many', { count: k.count }) : t(KIND_LABEL[k.kind])))
  let withLine: string | null = null
  if (kindNames.length > 0) {
    let list: string
    try {
      list = new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(kindNames)
    } catch {
      list = kindNames.join(', ')
    }
    withLine = t('message.with', { list })
  }
  // each run of tool calls is one reasoning card where it happened; the model's
  // own reasoning (and calls an older row stored without a position) lead the first
  const items = groupSegments(segments, { leading: unreferencedToolCalls, hasReasoning: Boolean(msg.reasoning) })
  // the source strip sits between the reasoning card and the final answer; while streaming it waits for the
  // server to number the cited sources (the turn's last frame), so cards never appear and then renumber
  const showStrip = sources.length > 0 && (!streaming || sources.some((x) => x.n != null))
  let lastSteps = -1
  items.forEach((it, i) => {
    if (it.type === 'steps') lastSteps = i
  })
  const stripAt = lastSteps + 1

  // one piece of the answer, in the order the text had them
  const renderItem = (item: (typeof items)[number], i: number) => {
    if (item.type === 'steps') {
      const calls = item.calls as MessageToolCall[]
      return (
        <div key={`steps-${i}`}>
          <ReasoningCard reasoning={item.lead ? msg.reasoning : null} calls={calls as StepToolCall[]} active={Boolean(streaming) && item.tail} ended={i === lastSteps && stoppedEarly} />
          {calls.filter((tc) => tc.hasUi).map((tc, j) => (
            <McpAppFrame key={tc.id ?? j} tc={tc} />
          ))}
        </div>
      )
    }
    const seg = segments[item.index]!
    if (seg.kind === 'md') return <Markdown key={i} text={seg.text} streaming={!!streaming} />
    if (seg.kind === 'block' && seg.block?.type === 'uncertainty')
      return !showConfidence ? null : (
        <BlockErrorBoundary key={i} blockType="uncertainty" resetKey={seg.block}>
          <UncertaintyCard block={seg.block} />
        </BlockErrorBoundary>
      )
    if (seg.kind === 'block')
      // one malformed block becomes an inline block card; the prose
      // and the other blocks of this message keep rendering. A new
      // block object (regenerate, reload) gets a fresh attempt.
      return (
        <BlockErrorBoundary key={i} blockType={seg.block?.type} resetKey={seg.block}>
          <BlockRenderer
            blocks={[seg.block]}
            msgId={msg.id}
            models={models}
            onOpenDeck={onOpenDeck}
            onOpenSpreadsheet={onOpenSpreadsheet}
            onOpenDocument={onOpenDocument}
            isLatest={isLatest}
            onSubmitAnswers={onSubmitAnswers}
          />
        </BlockErrorBoundary>
      )
    if (seg.kind === 'loading') return <LoadingChip key={i} blockType={seg.blockType as string | undefined} />
    return null
  }

  return (
    <div data-msg-role="assistant" className="animate-fade-in">
      <div className="flex items-center gap-2 mb-3 text-label">
        <div className="ai-mark" aria-hidden>
          <Logo size={16} variant="mark" />
        </div>
        <span data-msg-assistant-name className="font-semibold text-fg">{assistantName}</span>
        {withLine && <span className="text-muted min-w-0 truncate">{withLine}</span>}
      </div>
      <div className="min-w-0">
        {/* ephemeral skill badge: which authored skill(s) the router activated
            for this turn. Only while streaming — not persisted. */}
        {streaming && msg.activeSkills && msg.activeSkills.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2 animate-fade-in">
            {msg.activeSkills.map((sk) => (
              <span
                key={sk.name}
                title={localizedSkill(t, sk).description}
                className="inline-flex items-center gap-1.5 text-caption font-medium text-accent-text bg-accent-soft rounded-pill pl-1.5 pr-2.5 py-1"
              >
                <Icon.SkillGlyph size={13} className="shrink-0" />
                {localizedSkill(t, sk).title}
                {sk.uc === true && <span className="font-normal opacity-80">· {t('ucskills.badge')}</span>}
              </span>
            ))}
          </div>
        )}
        {/* the answer region: announced politely, and only once complete
            (aria-busy while tokens stream) */}
        <CitationsContext.Provider value={citeCtx}>
        <div ref={exportRef} aria-live="polite" aria-busy={streaming ? 'true' : 'false'}>
          <div className="prose-chat msg-prose">
            {items.map((item, i) => (
              <Fragment key={i}>
                {showStrip && i === stripAt && <SourceStrip sources={sources} />}
                {renderItem(item, i)}
              </Fragment>
            ))}
            {showStrip && stripAt >= items.length && <SourceStrip sources={sources} />}
            {/* C-06: a write MCP call waits for the user (only while the turn runs: the server denies it when the turn ends) */}
            {streaming && pendingApprovals(toolCalls).map((tc) => <ToolApprovalCard key={tc.approval.approvalId} approval={tc.approval} />)}
            {/* an A2A agent that needs the user's own sign-in (agents-t11): one card per provider, once the turn has ended */}
            {!streaming && authCards.map(({ card, label }) => <AgentAuthCard key={card.provider} card={card} agentName={label} onRetry={retry as VoidFn | null | undefined} />)}
            {/* one progress signal at a time (showThinkingRow): the cursor while
                prose streams, the chip while a tool runs or a block is typed,
                the Thinking row only when nothing else shows the turn is alive */}
            {streaming && last?.kind === 'md' && <span className="stream-cursor" />}
            {showThinkingRow({ streaming, segments }) && (
              <div className={segments.length ? 'mt-2' : ''}>
                <ThinkingIndicator buildingKey={buildingKey} />
              </div>
            )}
          </div>
          {err ? (
            <NoticeCard kind="error" text={err.message} onRetry={retry as VoidFn | undefined} prompt={err.prompt as string | undefined} />
          ) : notice ? (
            <NoticeCard kind={notice.kind} text={notice.text} onRetry={(streaming ? null : retry) as VoidFn | undefined} onContinue={(notice.kind === 'stopped' ? cont : null) as VoidFn | undefined} />
          ) : emptyRow ? (
            <NoticeCard kind="error" text={t('message.emptyAnswer')} onRetry={retry as VoidFn | undefined} />
          ) : null}
          <RefusalNotices refusals={msg.refusals} />
        </div>
        </CitationsContext.Provider>

        {footer && (
          // two cohesive groups that wrap: when the chat column narrows (studio
          // focus mode) the buttons stay on one line and the model/token/cost
          // info drops to its own line — never overflowing
          <div className="flex flex-wrap items-center gap-x-1 gap-y-0.5 mt-2 text-caption text-faint">
            {toolbar && (
              <span data-msg-actions role="toolbar" aria-label={t('message.actions')} className="inline-flex items-center gap-0.5">
                <CopyButton text={plainText} />
                {canRegenerate && (
                  <ActionButton label={t('message.regenerate')} onClick={() => onRegenerate(msg.id)}>
                    <Icon.Regenerate size={15} />
                  </ActionButton>
                )}
                <ActionButton
                  label={speaking ? t('message.stopListening') : t('message.listenResponse')}
                  pressed={speaking}
                  onClick={() => onSpeak(plainText, String(msg.id))}
                >
                  {speaking ? <Icon.Stop size={15} /> : <Icon.Speaker size={15} />}
                </ActionButton>
                <ActionButton label={t('message.exportPdf')} onClick={() => exportMessageToPdf(exportRef.current, t('message.pdfTitle', { name: assistantName }))}>
                  <Icon.FileText size={15} />
                </ActionButton>
                {hasVariants && (
                  <span className="inline-flex items-center gap-0.5 ml-0.5">
                    <span className="mr-1 w-px h-3 bg-border" aria-hidden />
                    <ActionButton
                      label={t('message.previousVersion')}
                      disabled={variantIndex === 0}
                      onClick={() => onSwitchVariant(msg.id, variants[variantIndex - 1]!.id)}
                    >
                      <Icon.ChevronLeft size={14} />
                    </ActionButton>
                    <span className="tabular-nums px-0.5">{t('message.versionOf', { index: variantIndex + 1, total: variants.length })}</span>
                    <ActionButton
                      label={t('message.nextVersion')}
                      disabled={variantIndex === variants.length - 1}
                      onClick={() => onSwitchVariant(msg.id, variants[variantIndex + 1]!.id)}
                    >
                      <Icon.ChevronRight size={14} />
                    </ActionButton>
                  </span>
                )}
              </span>
            )}
            <span className="inline-flex items-center gap-1 whitespace-nowrap ml-auto">
              {routeChip && (
                <span className="inline-flex items-center gap-1 font-medium text-muted" data-testid="route-chip" title={t('message.routeChipTitle', { tier: t(`models.routing.tier.${routeChip.tier}`) })}>
                  <Icon.Brain size={14} className="shrink-0 text-accent-text" />
                  {chipLevel
                    ? t('message.routeChip', { model: routedMeta?.label || routeChip.model, level: t(`modelPicker.effort.${chipLevel}`) })
                    : t('message.routeChipPlain', { model: routedMeta?.label || routeChip.model })}
                </span>
              )}
              {!routeChip && meta && (
                <span className="inline-flex items-center gap-1 font-medium text-muted" data-testid="model-chip">
                  <ProviderMark model={{ provider: meta.provider, id: meta.id }} size={14} title={meta.label || meta.id} className="shrink-0" />
                  {meta.label}
                </span>
              )}
              {(pt || ct) && (
                <span title={t('message.tokensInOut')}>
                  · {pt ?? '–'}↑ {ct ?? '–'}↓
                </span>
              )}
              {costText && turnCost != null ? (
                <span
                  data-testid="msg-cost"
                  title={`${t('message.turnCost', { answer: fmtExactUsd(Math.max(0, turnCost - (msg.turn_overhead_usd ?? 0))), overhead: fmtExactUsd(msg.turn_overhead_usd ?? 0) })}${msg.turn_unpriced_calls ? ` ${t('message.turnUnpriced', { n: msg.turn_unpriced_calls })}` : ''}`}
                >
                  · ~{costText}
                </span>
              ) : costText ? (
                <span data-testid="msg-cost" title={t('message.estimatedCost')}>· ~{costText}</span>
              ) : (
                cost != null && <span data-testid="msg-cost" title={t('message.estimatedCost')}>· ~{fmtCost(cost)}</span>
              )}
            </span>
            {/* Two-model media pipeline disclosure: the audio/video was read by a
                different model (Gemini) than the one that wrote this answer. */}
            {msg.media_processing?.model && (
              <span
                className="inline-flex items-center gap-1 whitespace-nowrap"
                title={t('message.mediaProcessedTitle', {
                  files: (msg.media_processing.files || []).join(', '),
                })}
              >
                <Icon.Waveform size={12} className="shrink-0 opacity-70" />
                {t('message.mediaProcessedBy', {
                  model: models.find((m) => m.id === msg.media_processing!.model)?.label || 'Gemini',
                })}
                {msg.media_processing.usage && (
                  <>
                    {' · '}
                    <CostBadge usage={msg.media_processing.usage} model={msg.media_processing.model} models={models} />
                  </>
                )}
              </span>
            )}
            {/* Unity Catalog skill disclosure: which released skill steered this answer, and the approved version it ran. */}
            {msg.uc_skills && msg.uc_skills.length > 0 && (
              <span
                className="inline-flex items-center gap-1"
                data-uc-applied
                title={msg.uc_skills.map((s) => t('ucskills.appliedTitle', { title: s.title, sha: String(s.sha256).slice(0, 8) })).join('\n')}
              >
                <Icon.SkillGlyph size={12} className="shrink-0 opacity-70" />
                {t('ucskills.applied', { names: msg.uc_skills.map((s) => s.title).join(', ') })}
              </span>
            )}
            {/* Intent-classifier disclosure: a cheap/fast model read the
                request's intent before the answer; its spend is shown. */}
            {/* Smart-routing disclosure: OpenJev picked the model and the level before the answer; its spend is shown. */}
            {routeChip?.usage && (
              <span className="inline-flex items-center gap-1 whitespace-nowrap" data-testid="route-cost" title={t('message.routeCostTitle')}>
                {t('message.routeCostBy')}
                {/* the router endpoint is usually not a catalog model (no list price): then only the disclosure shows */}
                {models.some((m) => m.id === routeChip.endpoint) && (
                  <>
                    {' · '}
                    <CostBadge usage={routeChip.usage} model={routeChip.endpoint || undefined} models={models} />
                  </>
                )}
              </span>
            )}
            {msg.intent_classify?.usage && (
              <span className="inline-flex items-center gap-1 whitespace-nowrap" title={t('message.intentClassifyTitle')}>
                <Icon.Sparkle size={12} className="shrink-0 opacity-70" />
                {t('message.intentClassifyBy', {
                  model: models.find((m) => m.id === msg.intent_classify!.model)?.label || 'Haiku',
                })}
                {' · '}
                <CostBadge usage={msg.intent_classify.usage} model={msg.intent_classify.model} models={models} />
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

// Memoized: while one bubble streams, the parent re-renders the whole message
// list every frame. Completed messages receive identical props (referentially
// stable via useCallback in the parent + a stable `msg` object), so memo skips
// re-rendering them entirely — the streaming bubble is the only one whose props
// actually change. Default shallow comparison is correct here because the
// parent no longer allocates fresh callbacks/objects per render.
export default memo(Message)
