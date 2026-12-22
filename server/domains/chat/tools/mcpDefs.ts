import { listMcpServerCached } from '../../mcp/mcpClient.ts'
import type { Json, McpGuideServer } from './types.ts'

export function sanitizeToolName(rawName: string): string {
  const raw = rawName.replace(/[^a-zA-Z0-9_-]/g, '_')
  if (raw.length <= 64) return raw
  // Deterministic short suffix keeps names unique without needing a lookup by hash.
  let hash = 0
  for (const ch of raw) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return raw.slice(0, 55) + '_' + hash.toString(36).slice(0, 8)
}

// Function names for MCP tools. The name is the model's strongest signal for
// picking a tool, so it must keep the TOOL's own name readable. The old
// `mcpext__<catalog.schema.service>__<tool>` blew past the 64-char limit for any
// real three-part name (e.g. lojinha_do_tio_pedro_catalog.default.firecrawl_mcp)
// and sanitizeToolName's truncate+hash chopped the tool name off entirely —
// 28 tools named `mcpext__lojinha_do_tio_pedro_catalog_default_firecrawl_m_<hash>`.
// Now: `mcp_<service>__<tool>` (service = last segment, capped), the tool name
// kept whole whenever it fits; a colliding service segment (same service name
// in two catalogs) gets a short hash of the full name.
export function shortHash(str: string): string {
  let hash = 0
  for (const ch of str) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return hash.toString(36).slice(0, 5)
}

export function mcpServerSlug(serviceName: string, takenSlugs: Map<string, string>): string {
  const clean = (x: string) => x.replace(/[^a-zA-Z0-9_-]/g, '_')
  let slug = clean(String(serviceName).split('.').pop() || 'mcp').slice(0, 24)
  const owner = takenSlugs.get(slug)
  if (owner && owner !== serviceName) slug = `${slug.slice(0, 18)}_${shortHash(serviceName)}`
  takenSlugs.set(slug, serviceName)
  return slug
}

export function mcpToolFnName(slug: string, toolName: unknown): string {
  const tool = String(toolName).replace(/[^a-zA-Z0-9_-]/g, '_')
  const name = `mcp_${slug}__${tool}`
  if (name.length <= 64) return name
  const head = `mcp_${slug}__`
  const room = 64 - head.length - 6 // '_' + 5-char hash
  return `${head}${tool.slice(0, Math.max(room, 8))}_${shortHash(tool)}`.slice(0, 64)
}

// External MCP servers expose an arbitrary, only-known-at-runtime tool list —
// discovering it on every chat turn would add a slow gateway round trip per
// enabled connection, so listings are cached per (user, connection) with
// stale-while-revalidate (see listMcpServerCached in mcpClient.js). A cold miss
// waits up to this long on the turn (measured 2.6–4.4s for Firecrawl, so the
// old 4s bound dropped it on most cold turns); past it the listing keeps
// running in the background and the next turn gets the tools.
const MCP_COLD_LIST_TIMEOUT_MS = 8000

export const listMcpServerForTurn = (url: string, token: string, email: string, ui = false) =>
  listMcpServerCached(url, token, email, { timeoutMs: MCP_COLD_LIST_TIMEOUT_MS, ui })

// Human label for an MCP server: the admin-set display name, else the last
// segment of the three-part name prettified (same rule as the client).
export function mcpLabel(name: unknown, info: Json): string {
  if (info?.displayName) return info.displayName
  return (String(name).split('.').pop() || String(name)).replace(/[_-]+/g, ' ').replace(/\b\w/g, (m: string) => m.toUpperCase())
}

// Server-provided instructions can be long (Firecrawl's are ~1.7k chars); keep
// the guide bounded per server so many connected MCPs can't bloat every turn.
const MCP_INSTRUCTIONS_MAX = 2000

/**
 * The per-turn "what each MCP server is for" guide. Raw MCP tool defs only say
 * what ONE tool does, in the server's own words — the model never learned that
 * e.g. "firecrawl_search" is its live-web access, so it answered "I have no web
 * access" with the tool sitting right there. This names each connected server,
 * its purpose (the admin/catalog description) and the server's own
 * instructions, plus the rule to check the tools before claiming a limitation.
 */
export function buildMcpToolGuide(servers: McpGuideServer[]): string {
  if (!servers.length) return ''
  const blocks = servers.map((s) => {
    const lines = [`### ${s.label} (servidor MCP \`${s.name}\`)`]
    if (s.error) {
      lines.push(`INDISPONÍVEL neste turno: ${s.error.slice(0, 300)}. Se o pedido depender dele, explique isso ao usuário (e o link de login, se houver) em vez de responder como se ele não existisse.`)
      return lines.join('\n')
    }
    if (s.purpose) lines.push(`Para que serve: ${s.purpose}`)
    lines.push(`Tools (prefixo \`${s.prefix}\`): ${s.toolNames!.join(', ')}`)
    if (s.instructions) {
      const ins = s.instructions.length > MCP_INSTRUCTIONS_MAX ? `${s.instructions.slice(0, MCP_INSTRUCTIONS_MAX)}…` : s.instructions
      lines.push(`Instruções do próprio servidor:\n${ins}`)
    }
    return lines.join('\n')
  })
  return (
    '=== SERVIDORES MCP CONECTADOS NESTE TURNO ===\n' +
    'Além das ferramentas nativas, o usuário conectou os servidores MCP abaixo. Eles AMPLIAM o que você ' +
    'consegue fazer — leia para que cada um serve. ANTES de dizer que não tem acesso a algo (internet, ' +
    'notícias, eventos recentes, páginas web, um sistema externo…), confira se algum destes servidores ' +
    'cobre o pedido; se cobrir, USE a ferramenta em vez de recusar ou responder de memória. Perguntas sobre ' +
    'fatos atuais/recentes (notícias, "ontem", "hoje", cotações, resultados) NÃO são conhecimento geral: ' +
    'se houver uma ferramenta de busca/navegação na web abaixo, use-a e cite as fontes.\n\n' +
    blocks.join('\n\n')
  )
}
