// Offline readiness per tool (sched-g-t4, design-schedules-jobs.md §15.19.1, §15.10 Q-r, ADR-h): a scheduled turn runs with the user's OFFLINE token (the
// allowlisted scopes only), so a tool whose platform path refuses that grant is WITHHELD from the turn and disclosed, never attempted. A missing tool never
// pauses a schedule: the run still succeeds, says what it could not use, and the chat opens with a notice.
//
// Pure: no network, no clock, no database. What is `offline_ok` rests on T0's live results (Q-r: with the `ai-gateway` scope Genie One and web search work);
// everything else that rides the gateway, and everything that needs Files, is `interactive_only` until proven.

export type OfflineClass = 'offline_ok' | 'interactive_only'
export type OfflineReason = 'files' | 'gateway_mcp' | 'unproven'
/** the boot-time fact the engine's self-check records (server/domains/schedules/offlineGateway.ts): does the gateway MCP accept the offline grant? */
export type OfflineGatewayStatus = 'ok' | 'denied' | 'unknown'
export type OfflineToolId = 'genie_one' | 'web_search' | 'image_generation' | 'skills' | 'external_mcp' | 'agents' | 'other'
export interface DroppedTool {
  tool: OfflineToolId
  reason: OfflineReason
}

/** The gateway MCP services T0 proved with the offline token (Q-r): `tools/list` and a `tools/call` answered 200. */
export const OFFLINE_GENIE_ONE_SERVICE = 'system.ai.genie_one_mcp'
export const OFFLINE_WEB_SEARCH_SERVICE = 'system.ai.web_search'

type Ref = Record<string, unknown> | string | null | undefined

const kindOf = (ref: Ref): string | null => (ref && typeof ref === 'object' && typeof ref.kind === 'string' ? ref.kind : null)

/** A turn ref as a schedule records it (server/domains/schedules/admission.ts: 'genie-one', 'web-search', 'image-gen', 'mcp-external:<service>', 'agent:<key>', 'artifact:*') as the object form. */
function normalize(ref: Ref): Ref {
  if (typeof ref !== 'string') return ref
  if (ref === 'genie-one' || ref === 'web-search' || ref === 'image-gen') return { kind: ref }
  if (ref.startsWith('mcp-external:') && ref.length > 'mcp-external:'.length) return { kind: 'mcp-external', connectionName: ref.slice('mcp-external:'.length) }
  if (ref.startsWith('agent:') && ref.length > 'agent:'.length) return { kind: 'agent', key: ref.slice('agent:'.length) }
  return ref // an artifact id: nothing that rides the gateway or Files
}

/**
 * The ONE mapping from a recorded ref (a string like 'genie-one', 'mcp-external:<service>', or an object with a `kind`) to what `buildToolDefs` reads, for a scheduled turn.
 * Web search and image generation are not refs (the turn decides them), an artifact id is kept as it is (the capabilities hang on it), and anything unknown is null: ignored.
 */
export function toTurnRef(input: unknown): Record<string, unknown> | string | null {
  if (typeof input === 'string' && input.startsWith('artifact:')) return input
  const ref = normalize(input as Ref)
  if (ref && typeof ref === 'object' && typeof ref.kind === 'string' && ref.kind !== 'web-search' && ref.kind !== 'image-gen') {
    if (ref.kind === 'mcp-external' && (typeof ref.connectionName !== 'string' || !ref.connectionName)) return null
    return ref
  }
  return null
}

/** Whether a schedule recorded native web search (the turn's own tool, not a ref buildToolDefs reads): a scheduled turn offers it ONLY then, so it never offers what the card did not disclose. */
export function hasRecordedWebSearch(refs: readonly unknown[] | null | undefined): boolean {
  return (Array.isArray(refs) ? refs : []).some((r) => r === 'web-search' || (!!r && typeof r === 'object' && (r as Record<string, unknown>).kind === 'web-search' && (r as Record<string, unknown>).off !== true))
}

/** which tool a ref is, for the words the user reads */
function toolOf(input: Ref): OfflineToolId {
  const ref = normalize(input)
  const kind = kindOf(ref)
  if (kind === 'genie-one') return 'genie_one'
  if (kind === 'web-search') return 'web_search'
  if (kind === 'image-gen') return 'image_generation'
  if (kind === 'uc-skill') return 'skills'
  if (kind === 'agent') return 'agents'
  if (kind === 'mcp-external') {
    const name = (ref as Record<string, unknown>).connectionName
    if (name === OFFLINE_GENIE_ONE_SERVICE) return 'genie_one'
    if (name === OFFLINE_WEB_SEARCH_SERVICE) return 'web_search'
    return 'external_mcp'
  }
  return 'other'
}

/** The reason a ref is withheld offline, or null when it is offline_ok. */
export function offlineToolReason(input: Ref, gateway: OfflineGatewayStatus = 'unknown'): OfflineReason | null {
  const ref = normalize(input)
  if (typeof ref === 'string') return null // an artifact id: nothing that rides the gateway or Files
  const kind = kindOf(ref)
  if (kind === null) return 'unproven'
  if (kind === 'image-gen' || kind === 'uc-skill') return 'files'
  // An agent run is `interactive_only` (unproven): T0 probed serving, SQL, Genie spaces/One and web search with the offline token, but never an agent's own tool loop
  // (it can reach UC functions, MCP services and Files). Withheld and named until a live probe shows it works; flipping it is this one line.
  if (kind === 'agent') return 'unproven'
  if (kind === 'genie' || kind === 'vector-search' || kind === 'uc') return null
  if (kind === 'genie-one' || kind === 'web-search') return gateway === 'denied' ? 'gateway_mcp' : null
  if (kind === 'mcp-external') {
    const tool = toolOf(ref)
    return (tool === 'genie_one' || tool === 'web_search') && gateway !== 'denied' ? null : 'gateway_mcp'
  }
  return 'unproven'
}

export const offlineToolClass = (ref: Ref, gateway: OfflineGatewayStatus = 'unknown'): OfflineClass => (offlineToolReason(ref, gateway) === null ? 'offline_ok' : 'interactive_only')

/** The refs a scheduled turn may offer, in order, and what was withheld (one entry per tool, with its reason). Never mutates its input. */
export function splitOfflineTools<T>(refs: readonly T[] | null | undefined, gateway: OfflineGatewayStatus = 'unknown'): { kept: T[]; dropped: DroppedTool[] } {
  const kept: T[] = []
  const dropped: DroppedTool[] = []
  for (const ref of Array.isArray(refs) ? refs : []) {
    const reason = offlineToolReason(ref as Ref, gateway)
    if (reason === null) {
      kept.push(ref)
      continue
    }
    const tool = toolOf(ref as Ref)
    if (!dropped.some((d) => d.tool === tool)) dropped.push({ tool, reason })
  }
  return { kept, dropped }
}

/** a tool the turn would offer BY ITSELF (not from a recorded ref), withheld offline: image generation and the skills read through Files */
export const offlineBuiltinDrops = (): DroppedTool[] => [
  { tool: 'image_generation', reason: 'files' },
  { tool: 'skills', reason: 'files' }
]

type Lang = 'pt' | 'en' | 'es'
const NAMES: Record<Lang, Record<OfflineToolId, string>> = {
  pt: { genie_one: 'Genie One (dados da empresa)', web_search: 'busca na web', image_generation: 'geração de imagem', skills: 'habilidades do catálogo', external_mcp: 'conexões externas', agents: 'agentes', other: 'outra ferramenta' },
  en: { genie_one: 'Genie One (company data)', web_search: 'web search', image_generation: 'image generation', skills: 'catalog skills', external_mcp: 'external connections', agents: 'agents', other: 'another tool' },
  es: { genie_one: 'Genie One (datos de la empresa)', web_search: 'búsqueda en la web', image_generation: 'generación de imágenes', skills: 'habilidades del catálogo', external_mcp: 'conexiones externas', agents: 'agentes', other: 'otra herramienta' }
}
const AND: Record<Lang, string> = { pt: ' e ', en: ' and ', es: ' y ' }
const pickLang = (l: string): Lang => (l === 'en' || l === 'es' ? l : 'pt')

function listOf(dropped: readonly DroppedTool[], lang: Lang): string {
  const names = dropped.map((d) => NAMES[lang][d.tool])
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')}${AND[lang]}${names[names.length - 1]}`
}

/** The one system line the model gets: what it does not have in this run, so it says so instead of guessing. Empty when nothing is missing. */
export function offlineDirective(dropped: readonly DroppedTool[], lang: string = 'pt'): string {
  if (!dropped.length) return ''
  const l = pickLang(lang)
  const list = listOf(dropped, l)
  if (l === 'en') return `This is a scheduled run and the user is not in the app. These tools are not available in this run: ${list}. Do not try to use them; say plainly in your answer that you could not use them.`
  if (l === 'es') return `Esta es una ejecución programada y el usuario no está en la aplicación. Estas herramientas no están disponibles en esta ejecución: ${list}. No intentes usarlas; di claramente en tu respuesta que no pudiste usarlas.`
  return `Esta é uma execução agendada e o usuário não está no aplicativo. Estas ferramentas não estão disponíveis nesta execução: ${list}. Não tente usá-las; diga claramente na resposta que não foi possível usá-las.`
}

/** The notice at the top of the run's chat. Empty when nothing is missing. */
export function offlineNotice(dropped: readonly DroppedTool[], lang: string = 'pt'): string {
  if (!dropped.length) return ''
  const l = pickLang(lang)
  const list = listOf(dropped, l)
  if (l === 'en') return `ℹ️ In this run, ${list} was not available because it only works while you are in AI Prism.`
  if (l === 'es') return `ℹ️ En esta ejecución, ${list} no estuvo disponible porque solo funciona con usted en AI Prism.`
  return `ℹ️ Nesta execução, ${list} não estava disponível porque só funciona com você no AI Prism.`
}

// ---- the shapes the client reads (sched-g-t5, design §15.19.1) -------------------------------------------------------------------------------------------
/** The ids the client knows how to say (client/src/lib/scheduleGrant.ts OFFLINE_GAP_TOOLS); anything else is never shown. */
/** The ids a proposal may carry: the three above and the tools that stay offline_ok (kept so the card can say what the question used). */
export const PROPOSAL_TOOL_IDS: readonly string[] = ['genie_one', 'web_search', 'image_generation', 'genie_spaces', 'vector_search']

// The function names the turn gives the model (server/domains/chat/tools.ts: GENIE_ONE_TOOL_FN_NAME, WEB_SEARCH_TOOL_FN_NAME, WEB_FETCH_TOOL_FN_NAME, IMAGE_TOOL_FN_NAME); a test pins them.
export const TOOL_FN_NAMES = Object.freeze({ genieOne: 'ask_genie_one', webSearch: 'web_search', webFetch: 'web_fetch', image: 'generate_image', genieSpacePrefix: 'genie__', vectorSearchPrefix: 'vs__' })

/** The tool ids a turn used, from its tool-call NAMES (in first-use order, deduplicated): only the fixed ids, never a name from the model. */
export function usedToolIds(names: readonly string[] | null | undefined): string[] {
  const out: string[] = []
  const add = (id: string) => {
    if (!out.includes(id)) out.push(id)
  }
  for (const n of Array.isArray(names) ? names : []) {
    if (typeof n !== 'string') continue
    if (n === TOOL_FN_NAMES.genieOne) add('genie_one')
    else if (n === TOOL_FN_NAMES.webSearch || n === TOOL_FN_NAMES.webFetch) add('web_search')
    else if (n === TOOL_FN_NAMES.image) add('image_generation')
    else if (n.startsWith(TOOL_FN_NAMES.genieSpacePrefix)) add('genie_spaces')
    else if (n.startsWith(TOOL_FN_NAMES.vectorSearchPrefix)) add('vector_search')
  }
  return out
}

/**
 * A proposal's tool ids (what the card promised) -> the refs a schedule RECORDS (the vocabulary of server/domains/schedules/admission.ts FIXED_TOOL_REFS that the run reads back through
 * toTurnRef / hasRecordedWebSearch). Only the fixed list is understood: any other string is dropped, and ids with no fixed ref (Genie spaces and vector search need a specific
 * space/index the card never names) are not recordable. Pure and deterministic, so the server's own staged record is the only input.
 */
const RECORDED_REF_OF_ID: Readonly<Record<string, string>> = { web_search: 'web-search', genie_one: 'genie-one', image_generation: 'image-gen' }
export function recordedRefsOfProposalTools(ids: unknown): string[] {
  const out: string[] = []
  for (const id of Array.isArray(ids) ? ids : []) {
    const ref = typeof id === 'string' && Object.hasOwn(RECORDED_REF_OF_ID, id) ? RECORDED_REF_OF_ID[id]! : null
    if (ref && !out.includes(ref)) out.push(ref)
  }
  return out
}

const refOfId = (id: string): Ref => (id === 'genie_one' ? { kind: 'genie-one' } : id === 'web_search' ? { kind: 'web-search' } : id === 'image_generation' ? { kind: 'image-gen' } : id === 'vector_search' ? { kind: 'vector-search' } : { kind: 'genie' })

/**
 * What a proposal card carries: `tools` (what the question used) and `offline.interactiveOnly` (the subset a scheduled run cannot use). `genieSpaces` is never set:
 * there is no Genie-spaces stand-in for Genie One (no ask_genie_spaces), so the card never promises one.
 */
export function proposalOffline(used: readonly string[], gateway: OfflineGatewayStatus = 'unknown'): { tools: string[]; offline: { interactiveOnly: string[] } } {
  const tools = used.filter((id) => PROPOSAL_TOOL_IDS.includes(id))
  return { tools, offline: { interactiveOnly: tools.filter((id) => offlineToolClass(refOfId(id), gateway) === 'interactive_only') } }
}

/** The run chat's part: `{ type: 'schedule-run-notice', tools }`, or null when nothing was withheld. */
export function runNoticeBlock(dropped: readonly DroppedTool[]): { type: 'schedule-run-notice'; tools: OfflineToolId[] } | null {
  return dropped.length ? { type: 'schedule-run-notice', tools: dropped.map((d) => d.tool) } : null
}
