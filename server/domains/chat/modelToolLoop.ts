// The model↔tool loop: stream a round, run the tool calls it asks for, feed the results back, repeat until the model answers
// (or a ceiling, a spin or the tool-time budget cuts it). Extracted from server/domains/chat/turn.ts (item 11) with no behaviour change:
// the chat turn (all three routes and the headless run) calls it through runAssistantTurn, and the Studio agent node
// (server/domains/agents/agentFlow/agentNode.ts) calls it with its own message list and a response that never ends.
// `deps` is a test seam and the way turn.ts keeps its `turnDeps.invokeTool` indirection; production passes nothing else.
import { streamChat as defaultStreamChat } from '../../llm.ts'
import { logger } from '../../log.ts'
import { invokeTool as defaultInvokeTool } from './tools.ts'
import { askMcpWriteApproval, DECLINED_MESSAGE, HEADLESS_MESSAGE, McpWriteRefused } from '../mcp/mcpApproval.ts'
import type { ApprovalStore } from '../mcp/mcpApproval.ts'
import { dbApprovalStore } from '../../db/mcpApprovals.ts'
import { toolCallLabel } from './toolLabels.ts'
import { buildNewCandidatesHint } from './blocks.ts'
import { allocateCandidateIds } from '../../chartCandidateIds.ts'
import { registerToolSources, sourcesTag, stripForgedStructural } from './citations.ts'
import { buildUrlProvenance } from '../web/web.ts'
import { makeSlideStreamScanner } from '../../deckHtmlStream.ts'
import { createArtifactStage } from '../artifacts/artifactPersist.ts'
import { createTurnLeases } from './turnLeases.ts'
import { turnToolBudgetMs } from './toolRouting.ts'

// Loose: express/db/gateway payloads are untyped JS; this conversion adds types without changing runtime.
type Loose = any

export interface ModelToolLoopDeps {
  invokeTool?: (...args: Loose[]) => Promise<Loose>
  streamChat?: (...args: Loose[]) => AsyncIterable<Loose>
  /** C-06: where the approvals of write MCP calls live (Postgres in production); a test swaps it */
  approvals?: ApprovalStore
}

// Per-turn budget for tool time (server/domains/chat/toolRouting.ts); 0 = off.
const TURN_TOOL_BUDGET_MS = turnToolBudgetMs()

// C-07: said to the user when a write call was sent and the turn stopped (or the call timed out) before a reply: the outcome is unknown.
const UNCERTAIN_NOTICE = {
  en: 'The call to "{tool}" was sent, but the answer never arrived: whether it took effect is unknown. Check the other system before trying again.',
  pt: 'A chamada a "{tool}" foi enviada, mas a resposta não chegou: não se sabe se ela teve efeito. Confira no outro sistema antes de tentar de novo.',
  es: 'La llamada a "{tool}" se envió, pero la respuesta no llegó: no se sabe si surtió efecto. Revísalo en el otro sistema antes de intentarlo de nuevo.',
}

// Injected once, right before the guaranteed synthesis round (tools already
// dropped) — tells the model to STOP calling tools and deliver the final
// answer plus any requested artifact with the data gathered so far.
const SYNTHESIS_NUDGE =
  'Pare de usar ferramentas agora e escreva a resposta final ao usuário com os dados que você já ' +
  'reuniu até aqui. Se o pedido inclui um artefato (planilha, deck, gráfico), produza-o agora no ' +
  'bloco ```prism-block``` apropriado. Se algum dado ficou faltando, entregue o melhor resultado ' +
  'possível e diga em uma frase, com honestidade, o que não foi possível obter.'

export async function runModelToolLoop({
  req,
  res,
  send,
  model,
  temperature,
  reasoningEffort,
  apiMessages,
  toolDefs,
  toolResolvers,
  sessionId,
  chartState,
  imageModel,
  baseImages,
  lang = 'pt',
  signal,
  sourceRegistry = null,
  toolChoice = null,
  // C-06: 'ask' (default) = a write MCP call waits for the owner's approval; 'delegated' = the caller gates outward calls itself (an agent graph's
  // approval node, server/agentFlow/agentNode.ts), so they are not asked twice
  mcpWriteGate = 'ask',
  // C-06: true only for a turn a person started from the chat (chat, continue, regenerate). How the turn STARTED decides, never which identity it
  // runs as. Absent or false = nobody can approve: a write MCP call is refused at once, never waited on.
  interactive = false,
}: Loose, deps: ModelToolLoopDeps = {}) {
  let approvalStore: ApprovalStore | null = deps.approvals ?? null
  const invokeTool = deps.invokeTool ?? defaultInvokeTool
  const streamChat = deps.streamChat ?? defaultStreamChat
  let answer = ''
  // native reasoning/thinking trace across all rounds — streamed live to the UI
  // AND accumulated here so it can be persisted with the message for later
  // inspection. Bounded so a very long reasoning run can't bloat the row.
  let reasoning = ''
  const REASONING_CAP = 200_000
  const usage = { prompt_tokens: 0, completion_tokens: 0 }
  let hadUsage = false
  const toolTrace = []
  const toolCallIds: string[] = [] // every chip the server wrote into the answer ({{toolcall:ID}})
  const uiCapture = { count: 0 } // MCP Apps captured so far this turn (server/domains/chat/tools.ts caps it)
  // image refs produced by the generate_image tool this turn — returned so the
  // caller can resolve `image` prism-block fences against real image ids.
  const imageRefs = []
  let finishReason = null
  // null = ran to a natural finish; 'loop' = cut off spinning on identical
  // calls; 'ceiling' = hit MAX_ROUNDS. Surfaced to the user as an honest notice.
  let stoppedEarly = null
  // first tool call of the turn: TURN_TOOL_BUDGET_MS counts from here
  let toolStartedAt = null
  // the model/tool-loop failure, for the chat.turn span (the stream still ends normally)
  let turnError = null
  // the text of the round in flight: when a STOP aborts it (a detached turn keeps its partial answer), what streamed so far is not lost
  let liveContent = ''
  // artifacts the artifact tools made this turn: staged in memory, persisted by
  // the answer commit (server/domains/artifacts/artifactPersist.js, ADR-W2-2-c), never written here
  const artifacts = createArtifactStage()
  // the artifact leases this turn holds while it revises an artifact (versioning-v2): one per (turn, artifact), taken by the update_* tools before any
  // spend, handed to the commit, given back in finishTurn's `finally`. The stream carries artifact_phase for each.
  const leases = createTurnLeases({ email: req.email, token: req.token, send, sessionId })

  // Pure-HTML deck streaming (task #25): as the model writes the deck-html
  // block, surface each slide the instant it closes so the Studio builds live
  // instead of showing a blind spinner. One scanner per turn; slides accumulate
  // across rounds via the `deck_slide` event (client keys off `index`).
  const slideScanner = makeSlideStreamScanner({
    onTitle: (title: Loose) => send({ type: 'deck_stream_start', title }),
    onSlide: (html: Loose, index: Loose) => send({ type: 'deck_slide', html, index }),
  })

  // when this turn started: an agent tool call may not outlive it (server/domains/agents/agents/sources.ts)
  const turnStartedAt = Date.now()

  async function runRound(msgs: Loose, tools: Loose, choice: Loose = null) {
    let content = ''
    liveContent = ''
    let toolCalls = null
    for await (const chunk of streamChat(req.token, model, msgs, { temperature, tools, signal, reasoningEffort, ...(choice && tools?.length ? { toolChoice: choice } : {}) })) {
      if (chunk.reasoning) {
        // reasoning-summary tokens (if this endpoint streams them): kept OUT of
        // `content`/`answer` (never replayed to the model), but streamed live to
        // the UI and accumulated so the trace can be persisted for later review.
        send({ type: 'reasoning', value: chunk.reasoning })
        if (reasoning.length < REASONING_CAP) reasoning += chunk.reasoning
      }
      if (chunk.delta) {
        content += chunk.delta
        liveContent = content
        send({ type: 'token', value: chunk.delta })
        slideScanner(content)
      }
      if (chunk.usage) {
        usage.prompt_tokens += chunk.usage.prompt_tokens || 0
        usage.completion_tokens += chunk.usage.completion_tokens || 0
        hadUsage = true
      }
      if (chunk.finishReason) finishReason = chunk.finishReason
      if (chunk.toolCalls) toolCalls = chunk.toolCalls
      if (res.writableEnded) break
    }
    return { content, toolCalls }
  }

  try {
    // Hard backstop on tool-calling rounds — NOT "how many steps a task may
    // take" (that should be generous: query → iterate in Python → synthesize an
    // artifact is legitimately many rounds). This ceiling only catches truly
    // pathological runs; the real anti-spin mechanism is identical-call
    // detection below. Set high enough that a genuinely multi-step task never
    // hits it, low enough that a broken run can't rack up unbounded cost.
    const MAX_ROUNDS = 20
    // A model calling the EXACT same tool with the EXACT same arguments over and
    // over is stuck, not progressing — the classic agent failure mode. Distinct
    // calls (different Python code, a new Genie question) are real work and are
    // never counted here. Third identical repeat → force the model to wrap up.
    const REPEAT_LIMIT = 3
    const callCounts = new Map()
    let forceSynthesis = false
    for (let round = 0; round < MAX_ROUNDS && !res.writableEnded && !signal?.aborted; round++) {
      const lastRound = round === MAX_ROUNDS - 1
      // Drop tools on the final allowed round OR once the model is detected
      // spinning — either way it's forced to WRITE its answer with what it has
      // instead of calling yet another tool. Without a guaranteed synthesis
      // round, a turn that keeps calling tools exits with its last content being
      // a tool call (no prose): the message persists empty and any prism-block
      // the user asked for (a spreadsheet, a deck) is never authored.
      const overToolBudget = TURN_TOOL_BUDGET_MS > 0 && toolStartedAt !== null && Date.now() - toolStartedAt >= TURN_TOOL_BUDGET_MS
      const synthesize = lastRound || forceSynthesis || overToolBudget
      const roundTools = synthesize ? null : toolDefs
      if (synthesize) {
        // record WHY we're cutting tools, so the caller can surface an honest
        // notice — the answer isn't "complete", it's the best with data so far
        stoppedEarly = forceSynthesis ? 'loop' : overToolBudget && !lastRound ? 'time' : 'ceiling'
        // one-time nudge so the synthesis round produces the final answer AND
        // any requested artifact, not just a shrug
        // evidence: none
        apiMessages.push({ role: 'system', content: SYNTHESIS_NUDGE })
      }
      let result
      try {
        // a forced function (one `@` mention) only shapes the first round: later rounds read its result and answer freely
        result = await runRound(apiMessages, roundTools, round === 0 ? toolChoice : null)
      } catch (e: Loose) {
        // some endpoints reject the `tools` field outright — degrade once,
        // on the first round, instead of failing the whole answer
        if (roundTools && round === 0 && !signal?.aborted) {
          // never silent: a model that loses its tools answers "I cannot" about things the app can do (the GPT-6.1 Sol incident, sched-intent)
          logger.warn('model rejected the tools; the turn continues without them', { model, err: String(e?.message || e).slice(0, 300) })
          toolDefs = null
          // the tools are gone for the rest of the turn, so the line that says "you can propose a schedule" goes with them
          for (let i = apiMessages.length - 1; i >= 0; i--) {
            const m = apiMessages[i]
            if (m?.role === 'system' && typeof m.content === 'string' && /^(?:Agendamento|Scheduling|Programación):/.test(m.content)) apiMessages.splice(i, 1)
          }
          result = await runRound(apiMessages, null)
        } else {
          throw e
        }
      }
      // the server is the only writer of {{block|toolcall|cite|unc:…}}: a model-written one is removed from the raw text
      // (not part of the CITATIONS flag: the defence stays on when citations are off)
      answer += stripForgedStructural(result.content)
      liveContent = ''
      if (!result.toolCalls?.length || res.writableEnded || signal?.aborted) break

      // a model calling a tool with no parameters (e.g. the mcp-external
      // status tool) sometimes streams an empty `arguments` string instead
      // of "{}" — replaying that empty string back to the gateway as tool
      // history fails ("not a valid JSON string"), so it's normalized here,
      // once, before both replay and parsing below.
      for (const tc of result.toolCalls) {
        if (!tc.function.arguments) tc.function.arguments = '{}'
      }
      if (toolStartedAt === null) toolStartedAt = Date.now()

      // identical-call detection: signature = tool name + verbatim arguments.
      // Once any signature repeats REPEAT_LIMIT times the model is spinning —
      // flag it so the NEXT round drops tools and forces a wrap-up.
      for (const tc of result.toolCalls) {
        const sig = `${tc.function?.name}:${tc.function.arguments}`
        const n = (callCounts.get(sig) || 0) + 1
        callCounts.set(sig, n)
        if (n >= REPEAT_LIMIT) forceSynthesis = true
      }

      // inline markers (same mechanism as {{block:N}}) placed in the *display*
      // text only — apiMessages keeps the model's own plain content, so the
      // model never sees or has to reproduce these — so the frontend can
      // render each tool-call chip exactly where it happened in the
      // conversation, interleaved with the narrative, instead of grouping
      // every call before the answer regardless of when it actually ran
      for (const tc of result.toolCalls) toolCallIds.push(String(tc.id))
      answer += result.toolCalls.map((tc: Loose) => `\n\n{{toolcall:${tc.id}}}\n\n`).join('')

      apiMessages.push({ role: 'assistant', content: result.content || null, tool_calls: result.toolCalls })
      for (const tc of result.toolCalls) {
        const resolver = toolResolvers?.get(tc.function?.name)
        let args = {}
        try {
          args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}
        } catch {
          // malformed JSON from the model — run with empty args, the tool/UC
          // function will surface its own validation error
        }
        const label = toolCallLabel(resolver, args, tc.function?.name, lang)
        send({ type: 'tool_call', id: tc.id, name: tc.function?.name, label, args })

        const startedAt = Date.now()
        let resultText
        let status = 'ok'
        let newCandidates = []
        let uiResource = null
        let resultRefs: Loose = null
        let seeds: Loose[] = []
        let agentMeta: Loose = null // an agent call's { source, key, version, runId }: shown on the chip
        let traceArgs: Loose = args
        let uncertain: Loose = null // C-07: a write MCP call whose outcome is unknown
        try {
          if (!resolver) throw new Error('Tool não reconhecida pelo servidor.')
          // C-06: a WRITE external MCP call (anything not proven read-only, decided on the server) needs the owner's approval first. Headless: refused.
          // Nothing the model or a tool result says takes part: the answer is a separate authenticated request carrying a one-time nonce.
          if (resolver.kind === 'mcp-external' && resolver.toolClass !== 'read' && mcpWriteGate === 'ask') {
            if (interactive !== true) throw new McpWriteRefused('mcp_write_headless', HEADLESS_MESSAGE)
            approvalStore ??= dbApprovalStore()
            const waitStarted = Date.now()
            const outcome = await askMcpWriteApproval({
              store: approvalStore, owner: req.email, token: req.token, send, signal,
              call: { server: String(resolver.ref?.connectionName ?? resolver.label ?? ''), tool: String(resolver.mcpToolName ?? ''), args, toolCallId: String(tc.id), sessionId },
            })
            // the wait is the user's time, not the tools': it does not eat the turn's tool budget
            if (toolStartedAt !== null) toolStartedAt += Date.now() - waitStarted
            if (outcome !== 'approved') throw new McpWriteRefused('mcp_write_declined', DECLINED_MESSAGE)
          }
          // long-blocking tools (Genie polls up to 90s) report elapsed progress
          // so the chip shows "8s" ticking instead of a silent spinner
          const onProgress = ({ elapsedMs, meta, steps }: Loose) =>
            send({ type: 'tool_progress', id: tc.id, elapsedMs, ...(meta ? { meta } : {}), ...(Array.isArray(steps) ? { steps } : {}) })
          const invoked = await invokeTool(req.token, resolver, args, { sessionId, email: req.email, imageModel, baseImages, lang, onProgress, signal, model, send, artifacts, leases, toolCallId: tc.id, uiCapture, turnStartedAt, urlProvenance: buildUrlProvenance(apiMessages) })
          resultText = invoked.resultText
          agentMeta = invoked.meta ?? null
          // SH2: the context a new Genie conversation was seeded with is shown on the tool call (the viewer's own, so author-only)
          if (typeof invoked.contextSeed === 'string' && invoked.contextSeed) traceArgs = { ...args, contextSeed: invoked.contextSeed, ...(typeof invoked.contextSeedSource === 'string' ? { contextSeedSource: invoked.contextSeedSource } : {}), ...(Number.isFinite(invoked.contextSeedChars) ? { contextSeedChars: invoked.contextSeedChars } : {}) }
          uiResource = invoked.uiResource || null
          // item 34: what a full-result export needs (the SQL stays server-side, in chat_tool_calls.result_refs)
          resultRefs = invoked.resultRefs || null
          seeds = Array.isArray(invoked.sources) ? invoked.sources : []
          newCandidates = invoked.chartCandidates || []
          if (invoked.imageRefs?.length) imageRefs.push(...invoked.imageRefs)
          // an artifact tool's own model calls (deck slides) count in the answer's cost
          if (invoked.usage) {
            usage.prompt_tokens += invoked.usage.prompt_tokens || 0
            usage.completion_tokens += invoked.usage.completion_tokens || 0
            hadUsage = true
          }
        } catch (e: Loose) {
          if (e?.uncertain === true) {
            // C-07: a write that was sent and may have taken effect is RECORDED as uncertain even when the turn was stopped, never dropped
            status = 'uncertain'
            resultText = `ERROR: ${e.message}`
            uncertain = e
          } else {
            // a cancelled turn ends here: no result is recorded, no round follows
            if (signal?.aborted) throw e
            status = 'error'
            resultText = `ERROR: ${e.message}`
          }
        }
        const durationMs = Date.now() - startedAt
        toolTrace.push({ id: tc.id, name: tc.function?.name, label, args: traceArgs, result: resultText, status, durationMs, uiResource, resultRefs, agentMeta })
        send({ type: 'tool_result', id: tc.id, status, result: resultText, durationMs, ...(agentMeta ? { meta: agentMeta } : {}), ...(uiResource ? { hasUi: true, uiServiceName: uiResource.serviceName } : {}) })
        if (uncertain) {
          const note = (UNCERTAIN_NOTICE[lang as 'pt' | 'en' | 'es'] || UNCERTAIN_NOTICE.en).replace('{tool}', String(uncertain.tool ?? ''))
          answer += `\n\n${note}` // persisted with the answer, like the other notices
          send({ type: 'notice', code: 'mcp_call_uncertain', message: note, toolCallId: tc.id, tool: uncertain.tool })
          if (signal?.aborted) throw uncertain // stopped: the turn ends here, with the call on record
        }
        // sources come only from the tool's structured data (never from its text); ids are assigned here, in arrival order
        const added = sourceRegistry && status === 'ok' && seeds.length ? registerToolSources(sourceRegistry, tc.id, seeds) : []
        if (added.length) send({ type: 'source', toolCallId: tc.id, sources: added })

        let modelContent = resultText
        if (newCandidates.length && chartState) {
          allocateCandidateIds(chartState, newCandidates)
          modelContent += buildNewCandidatesHint(newCandidates)
        }
        if (added.length) modelContent += `\n\n${sourcesTag(added)}`
        apiMessages.push({ role: 'tool', tool_call_id: tc.id, content: modelContent })
      }
    }
  } catch (e: Loose) {
    // a cancel (the client left) is not an error to report: nobody is listening
    if (!signal?.aborted) {
      send({ type: 'error', error: e.message })
      turnError = e
    } else if (liveContent) {
      answer += stripForgedStructural(liveContent) // a stopped turn keeps what it had streamed
      liveContent = ''
    }
  }

  return { answer, toolCallIds, reasoning: reasoning || null, usage, hadUsage, toolTrace, imageRefs, artifacts, leases, truncated: finishReason === 'length', finishReason, stoppedEarly, cancelled: !!signal?.aborted, error: turnError }
}
