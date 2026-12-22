import type { BundleAttachment } from '../citations.ts'
import { MAX_BLOCKS } from '../blocks.ts'
import { offlineNotice, runNoticeBlock } from '../../../../shared/schedulesOffline.ts'
import type { DroppedTool } from '../../../../shared/schedulesOffline.ts'
import type { Loose } from './types.ts'
import { serverMsg } from './toolDefs.ts'

/**
 * Drives one assistant answer end-to-end: streams model output, executes any
 * tool calls (looping up to MAX_ROUNDS), and forwards SSE events as it goes.
 * `apiMessages` is mutated in place with the tool-call/tool-result turns.
 * Shared by /api/chat (new turns) and the regenerate endpoint (in-place
 * versions) — the only difference between them is how `apiMessages` and the
 * final message row get built around this call.
 * `chartState` ({nextId, items}) is mutated in place: a Genie tool call that
 * returns tabular data appends real, deterministic candidates to `items`,
 * numbered from the session-wide `nextId` counter, so the caller's later
 * extractPrismBlocks(answer, chartState.items) can resolve any prism-block
 * fence the model placed against them — including ones the model places in
 * a later turn, referencing data a tool call fetched earlier in the session.
 */

// Emits the ephemeral `skill_active` badge for a turn: the union of gated
// built-in capabilities (deck/spreadsheet) and routed authored skills,
// deduped by name, capped so the badge row stays compact. No-op when empty.
export function emitActiveSkills(send: Loose, skills: Loose) {
  const seen = new Set()
  const out = []
  for (const s of skills || []) {
    if (!s || seen.has(s.name)) continue
    seen.add(s.name)
    out.push({ name: s.name, title: s.title, description: s.description, ...(s.system === true ? { system: true } : {}), ...(s.uc === true ? { uc: true } : {}) })
  }
  if (out.length) send({ type: 'skill_active', skills: out.slice(0, 4) })
}

// Citations kill-switch (CITATIONS=off|0|false): no policy, no per-result tag, no resolution. Stored sources still reload.
export const citationsOn = (): boolean => !/^(off|0|false)$/i.test(String(process.env.CITATIONS ?? '').trim())

// What the user attached on the turn being answered, from the last user message of the history, so /chat, /continue,
// /regenerate and the headless run seed the same attachments. The column holds a JSON array: a plain file is its name (a
// string, as always); a ZIP/folder is the bundle manifest object (B31-2). Anything else in the array is ignored.
export function attachmentsOf(history: Loose): Array<string | BundleAttachment> {
  const last = [...(Array.isArray(history) ? history : [])].reverse().find((m: Loose) => m?.role === 'user')
  let raw = last?.attachments
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      raw = null
    }
  }
  if (!Array.isArray(raw)) return []
  const out: Array<string | BundleAttachment> = []
  for (const a of raw as unknown[]) {
    if (typeof a === 'string') {
      if (a) out.push(a)
    } else if (a && typeof a === 'object' && typeof (a as Loose).name === 'string' && Array.isArray((a as Loose).members)) out.push(a as BundleAttachment)
  }
  return out
}

// A `finish_reason: "length"` turn hit the model's max_tokens mid-answer. For
// deck turns that's fatal in a silent way: the unclosed ```prism-block fence é
// descartado pelo extractPrismBlocks e a mensagem persistida ficaria VAZIA, sem
// nenhum feedback (bug real: sessão presa em "gerando" deck e nada renderiza).
// Anexa um aviso visível ao conteúdo persistido e emite o evento `error`, que o
// frontend já mostra como toast + linha inline.
export function applyTruncationNotice(truncated: Loose, content: Loose, send: Loose, lang = 'pt') {
  if (!truncated) return content
  const notice = serverMsg(lang, 'truncation')
  send({ type: 'error', error: notice })
  return content ? `${content}\n\n${notice}` : notice
}

// The model was cut off before finishing on its own: either spinning on
// identical tool calls ('loop') or having hit the round ceiling ('ceiling').
// The synthesis round still produced a real answer with the data gathered, so
// this is an informational note, not an error — the answer is usable, just
// flagged as "best with what I had" so the user knows it wasn't a clean finish.
export function applyBlocksDroppedNotice(dropped: Loose, content: Loose, send: Loose, lang = 'pt', max = MAX_BLOCKS) {
  if (!(dropped > 0)) return content
  const notice = serverMsg(lang, 'blocksDropped')(dropped, max)
  send({ type: 'error', error: notice })
  return content ? `${content}\n\n${notice}` : notice
}

export function applyStoppedEarlyNotice(stoppedEarly: Loose, content: Loose, send: Loose, lang = 'pt') {
  const key = stoppedEarly === 'loop' ? 'stoppedLoop' : stoppedEarly === 'ceiling' ? 'stoppedCeiling' : stoppedEarly === 'time' ? 'stoppedTime' : null
  if (!key) return content
  const notice = serverMsg(lang, key)
  send({ type: 'error', error: notice })
  return content ? `${content}\n\n${notice}` : notice
}

/** An explicit turn imageModel the admin no longer offers was replaced (never silently): a `notice` event + a short line in the answer. */
// `requestedId`/`requestedName` are null when the requested id is not a catalog model: untrusted text is never echoed.
export interface ImageFallback { requestedId: string | null; requestedName: string | null; usedId: string; usedName: string }

export function applyImageFallbackNotice(fallback: ImageFallback | null | undefined, content: Loose, send: Loose, lang = 'pt') {
  if (!fallback) return content
  const message = serverMsg(lang, 'imageFallback')(fallback.requestedName, fallback.usedName)
  // names are already sanitized (serving.safeModelName); the line is one paragraph so it stays the trailing notice card
  send({ type: 'notice', code: 'image_model_fallback', message, requested: { id: fallback.requestedId, name: fallback.requestedName }, used: { id: fallback.usedId, name: fallback.usedName } })
  return content ? `${content}\n\n${message}` : message
}

/** The org tool policy could not be read, so every admin-disableable group was withheld for the turn (C-03): a `notice` event + one short line. No detail leaves the server. */
export function applyToolPolicyNotice(degraded: boolean | undefined, content: Loose, send: Loose, lang = 'pt') {
  if (!degraded) return content
  const message = serverMsg(lang, 'toolPolicyUnavailable')
  send({ type: 'notice', code: 'tool_policy_unavailable', message })
  return content ? `${content}\n\n${message}` : message
}

/** The tool-call names of the last assistant message in the history (the answer to the question a schedule is proposed for). */
export function lastAnswerToolNames(history: Loose): string[] {
  const list = Array.isArray(history) ? history : []
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === 'assistant') return (Array.isArray(list[i].tool_calls) ? list[i].tool_calls : []).map((t: Loose) => String(t?.name ?? ''))
  }
  return []
}

/** A scheduled run that had to do without tools says so at the TOP of its chat (never a failure, never a pause): a `notice` event, and a `schedule-run-notice` part the client renders. */
export function applyOfflineNotice(offline: { dropped: DroppedTool[] } | null | undefined, content: Loose, blocks: Loose[], send: Loose, lang = 'pt') {
  const part = runNoticeBlock(offline?.dropped ?? [])
  if (!part) return { content, blocks }
  send({ type: 'notice', code: 'offline_tools_missing', message: offlineNotice(offline!.dropped, lang), tools: part.tools })
  const next = [...blocks, part]
  const ph = `{{block:${next.length - 1}}}`
  return { content: content ? `${ph}\n\n${content}` : ph, blocks: next }
}
