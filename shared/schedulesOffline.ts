// Offline readiness per tool (sched-g-t4, design-schedules-jobs.md §15.19.1, §15.10 Q-r, ADR-h): a scheduled turn runs with the user's OFFLINE token (the
// allowlisted scopes only), so a tool whose platform path refuses that grant is WITHHELD from the turn and disclosed, never attempted. A missing tool never
// pauses a schedule: the run still succeeds, says what it could not use, and the chat opens with a notice.
//
// Pure: no network, no clock, no database. What is `offline_ok` rests on T0's live results (Q-r: with the `ai-gateway` scope Genie One and web search work);
// everything else that rides the gateway, and everything that needs Files, is `interactive_only` until proven.

export type OfflineClass = 'offline_ok' | 'interactive_only'
export type OfflineReason = 'files' | 'gateway_mcp' | 'unproven'
/** the boot-time fact the engine's self-check records (server/scheduler/offlineGateway.ts): does the gateway MCP accept the offline grant? */
export type OfflineGatewayStatus = 'ok' | 'denied' | 'unknown'
export type OfflineToolId = 'genie_one' | 'web_search' | 'image' | 'skills' | 'external_mcp' | 'other'
export interface DroppedTool {
  tool: OfflineToolId
  reason: OfflineReason
}

/** The gateway MCP services T0 proved with the offline token (Q-r): `tools/list` and a `tools/call` answered 200. */
export const OFFLINE_GENIE_ONE_SERVICE = 'system.ai.genie_one_mcp'
export const OFFLINE_WEB_SEARCH_SERVICE = 'system.ai.web_search'

type Ref = Record<string, unknown> | string | null | undefined

const kindOf = (ref: Ref): string | null => (ref && typeof ref === 'object' && typeof ref.kind === 'string' ? ref.kind : null)

/** which tool a ref is, for the words the user reads */
function toolOf(ref: Ref): OfflineToolId {
  const kind = kindOf(ref)
  if (kind === 'genie-one') return 'genie_one'
  if (kind === 'web-search') return 'web_search'
  if (kind === 'image-gen') return 'image'
  if (kind === 'uc-skill') return 'skills'
  if (kind === 'mcp-external') {
    const name = (ref as Record<string, unknown>).connectionName
    if (name === OFFLINE_GENIE_ONE_SERVICE) return 'genie_one'
    if (name === OFFLINE_WEB_SEARCH_SERVICE) return 'web_search'
    return 'external_mcp'
  }
  return 'other'
}

/** The reason a ref is withheld offline, or null when it is offline_ok. */
export function offlineToolReason(ref: Ref, gateway: OfflineGatewayStatus = 'unknown'): OfflineReason | null {
  if (typeof ref === 'string') return null // an artifact or capability id: nothing that rides the gateway or Files
  const kind = kindOf(ref)
  if (kind === null) return 'unproven'
  if (kind === 'image-gen' || kind === 'uc-skill') return 'files'
  if (kind === 'genie' || kind === 'vector-search' || kind === 'uc' || kind === 'agent') return null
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
  { tool: 'image', reason: 'files' },
  { tool: 'skills', reason: 'files' }
]

type Lang = 'pt' | 'en' | 'es'
const NAMES: Record<Lang, Record<OfflineToolId, string>> = {
  pt: { genie_one: 'Genie One (dados da empresa)', web_search: 'busca na web', image: 'geração de imagem', skills: 'habilidades do catálogo', external_mcp: 'conexões externas', other: 'outra ferramenta' },
  en: { genie_one: 'Genie One (company data)', web_search: 'web search', image: 'image generation', skills: 'catalog skills', external_mcp: 'external connections', other: 'another tool' },
  es: { genie_one: 'Genie One (datos de la empresa)', web_search: 'búsqueda en la web', image: 'generación de imágenes', skills: 'habilidades del catálogo', external_mcp: 'conexiones externas', other: 'otra herramienta' }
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
