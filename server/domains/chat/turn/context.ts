import { mediaModelName } from '../transcribe.ts'
import { compactionContext } from '../compaction.ts'
import { stripBlockPlaceholders } from '../blocks.ts'
import { stripAttach } from '../../../lib/embeddings.ts'
import { appendHiddenPayloadNotice, appendToolRecap } from '../toolRecap.ts'
import { embed } from '../../../llm.ts'
import { retrieveRelevantMessages } from '../../../db/search.ts'
import { logger } from '../../../log.ts'
import type { Loose } from './types.ts'

export const ATTACH_MARKER = '\n\n--- ANEXOS ---\n\n'

// Two-model media disclosure: audio/video is read by the media model (Gemini),
// then the user's chosen model writes the answer over that transcript. When the
// two differ, return { model, files } so the UI can attribute the media hop;
// null when nothing was media-processed or the same model did both. Chunk names
// ("… (parte K de N).wav" from browser segmentation) collapse to their source.
export function computeMediaProcessing(mediaProcessedFiles: Loose, answeringModel: Loose, usageTotal: Loose) {
  if (!mediaProcessedFiles?.length) return null
  const mm = mediaModelName()
  if (!mm || mm === answeringModel) return null
  const files = [...new Set(mediaProcessedFiles.map((n: Loose) => n.replace(/ \(parte \d+ de \d+\)\.wav$/, '')))]
  const out: Loose = { model: mm, files }
  // token usage of the media-understanding step, so the UI can show its cost
  if (usageTotal?.any) {
    out.usage = { prompt_tokens: usageTotal.prompt_tokens, completion_tokens: usageTotal.completion_tokens }
  }
  return out
}

// Max prior messages replayed to the model per turn (see the window in
// /api/chat). Prompt caching reuses the stable prefix across tool rounds, but
// the prefix itself grows one turn at a time; without a cap a long thread
// reprocesses its entire history every turn. 40 messages ≈ 20 exchanges, well
// beyond the working context of a normal conversation, so it's invisible in
// practice while bounding worst-case latency/cost. The full history is still
// loaded for capability detection and block resolution — this caps only replay.
export const MAX_HISTORY_MESSAGES = 40

// Replay of the tool records of older assistant turns (server/domains/chat/toolRecap.ts). Off
// unless TOOL_RECAP=on: it adds tokens to every replayed tool turn.
const TOOL_RECAP_ENABLED = String(process.env.TOOL_RECAP || '').trim().toLowerCase() === 'on'

// Semantic history retrieval (Perplexity-style): when a session is longer than
// the recency window, retrieve the most relevant OLDER messages by pgvector
// similarity and splice them in — so the model "remembers" a detail from 60
// turns ago without replaying all 60. Behind a flag (default off) for safe,
// A/B-able rollout. `RECENCY_KEEP` messages always go verbatim; up to
// RETRIEVE_TOP_N older ones are added when they clear the similarity floor.
const HISTORY_RETRIEVAL = process.env.HISTORY_RETRIEVAL === 'on'

const RECENCY_KEEP = 8

const RETRIEVE_TOP_N = 6

const RETRIEVE_MIN_SIMILARITY = 0.4

// Appends the recent conversation to `apiMessages`, capped at the last
// MAX_HISTORY_MESSAGES turns (see the constant). Starts the window on a user
// turn so the first replayed message isn't a dangling assistant reply, and
// strips {{block:N}} placeholders the model doesn't need echoed back. Shared by
// /api/chat, /continue and /regenerate so all three window identically.
//
// `retrieved` (optional): semantically-relevant OLDER messages fetched by
// pgvector when HISTORY_RETRIEVAL is on. They're injected as ONE compact system
// message right before the recency window — NOT interleaved as real turns — so
// (a) the model clearly sees them as recalled context, not the live thread, and
// (b) the stable system prefix / recency tail keep their shape for prompt
// caching. Any retrieved message already inside the recency window is dropped.
//
// `summary` (optional): the conversation compaction in force (server/domains/chat/compaction.ts).
// `history` is then already the replay AFTER its anchor, and the summary goes in
// first as one system message standing in for everything before it.
// TOOL_RECAP=on also replays a bounded record of the tools each old assistant turn
// ran (server/domains/chat/toolRecap.ts); off by default, so the replay is unchanged.
export function pushWindowedHistory(apiMessages: Loose, history: Loose, retrieved: Loose = [], summary: Loose = null) {
  // evidence: none
  if (summary) apiMessages.push({ role: 'system', content: compactionContext(summary) })
  let windowed = history.length > MAX_HISTORY_MESSAGES ? history.slice(-MAX_HISTORY_MESSAGES) : history
  if (windowed.length && windowed.length < history.length && windowed[0].role !== 'user') {
    const firstUser = windowed.findIndex((m: Loose) => m.role === 'user')
    if (firstUser > 0) windowed = windowed.slice(firstUser)
  }
  if (retrieved.length) {
    const inWindow = new Set(windowed.map((m: Loose) => String(m.id)))
    const fresh = retrieved.filter((m: Loose) => !inWindow.has(String(m.id)))
    if (fresh.length) {
      const recalled = fresh
        .map((m: Loose) => `[${m.role === 'user' ? 'Usuário' : 'Assistente'}]: ${stripBlockPlaceholders(stripAttach(m.content)).slice(0, 800)}`)
        .join('\n\n')
      // evidence: none
      apiMessages.push({
        role: 'system',
        content:
          'Trechos relevantes de mais cedo NESTA conversa (recuperados por similaridade — ' +
          'use-os como memória do que já foi dito, sem repeti-los literalmente):\n\n' +
          recalled,
      })
    }
  }
  for (const m of windowed) {
    const content = stripBlockPlaceholders(m.content)
    apiMessages.push({
      role: m.role,
      // the full recap is opt-in (TOOL_RECAP=on); the notice for another participant's hidden payloads (D84) never is
      content: TOOL_RECAP_ENABLED ? appendToolRecap(content, m.role, m.tool_calls, m.id) : appendHiddenPayloadNotice(content, m.role, m.tool_calls),
    })
  }
}

// Attaches image data-URLs to the CURRENT user turn as vision input, so a
// vision-capable model actually sees a pasted/attached image (the AI Gateway
// accepts the OpenAI multimodal shape: content = [{type:'text'}, {type:
// 'image_url', image_url:{url:'data:...'}}]). Rewrites the LAST user message in
// apiMessages (the turn being answered) from a plain string into that array.
// No-op when there are no images. Kept out of persisted content — the DB row
// stores only text + the attachment names (bytes aren't re-sent on reload).
export function attachImagesToLastUserTurn(apiMessages: Loose, images: Loose) {
  if (!images?.length) return
  for (let i = apiMessages.length - 1; i >= 0; i--) {
    if (apiMessages[i].role !== 'user') continue
    const text = typeof apiMessages[i].content === 'string' ? apiMessages[i].content : ''
    apiMessages[i] = {
      role: 'user',
      content: [
        ...(text ? [{ type: 'text', text }] : []),
        ...images.flatMap((im: Loose) => [
          ...(im.label ? [{ type: 'text', text: `[Imagem: ${im.label}]` }] : []),
          { type: 'image_url', image_url: { url: im.dataUrl } },
        ]),
      ],
    }
    return
  }
}

// Fetches semantically-relevant older messages for this turn when
// HISTORY_RETRIEVAL is on and the session is longer than the recency window.
// Best-effort: any failure (embed/DB) returns [] so the turn proceeds on the
// recency window alone. `queryText` is the current user message (the retrieval
// query). Returns [] when the feature is off or there's nothing older to find.
export async function retrieveHistoryContext(req: Loose, sessionId: Loose, history: Loose, queryText: Loose, signal: Loose, { skip = async (): Promise<boolean> => false }: Loose = {}) {
  if (!HISTORY_RETRIEVAL) return []
  if (history.length <= RECENCY_KEEP) return [] // nothing older than the window
  const q = String(queryText || '').trim()
  if (q.length < 3) return []
  try {
    // a temporary chat (W3-6) never sends its query to the embedding service
    if (await skip()) return []
    const [qvec] = await embed(
      req.token,
      [`Instruct: Dada a mensagem atual do usuário, recupere trechos relevantes da conversa.\nQuery: ${q}`],
      { signal }
    )
    if (!qvec) return []
    return await retrieveRelevantMessages(req.email, req.token, sessionId, qvec, {
      topN: RETRIEVE_TOP_N,
      excludeRecent: RECENCY_KEEP,
      minSimilarity: RETRIEVE_MIN_SIMILARITY,
    })
  } catch (e: Loose) {
    logger.warn('history retrieval failed', { err: e })
    return []
  }
}
