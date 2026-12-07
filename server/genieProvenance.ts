// Genie One provenance (pure): which assets an answer used, found in the structured fields Genie returned plus the
// workspace links in its rendered text. Nothing here is trusted on its own: every link is only a NOMINATION that
// server/assetVerify.ts confirms with the user's own token, and every URL we emit is rebuilt from a validated id or name,
// never copied from the text. Design: .kilobrain/v2-scope/design-sources-attachments.md A.4.

import { genieSqlTables } from './citations.ts'
import { sanitizeLabel } from './toolMetadata.ts'

export interface GenieAssetRefs {
  agents: Array<{ spaceId: string; linkText: string }>
  tables: string[]
  threads: Array<{ threadId: string; linkText: string }>
  snippets: number
  deepLink: string | null
  unclassified: number
}

const MAX_LINKS = 200
const MAX_AGENTS = 3
const MAX_TABLES = 8
const MAX_THREADS = 2
const HEX32 = /^[0-9a-f]{32}$/
const PART = /^[\w$-]{1,255}$/
const LINK_RE = /\[([^\]\n]{0,200})\]\(([^)\s]{1,2048})\)/g
const SNIPPET_RE = /^#snippet-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const SQL_FENCE_RE = /```sql\s*\n([\s\S]*?)\n?```/gi

function workspaceUrl(raw: string, workspaceHost: string): URL | null {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && u.host.toLowerCase() === workspaceHost.toLowerCase() ? u : null
  } catch {
    return null
  }
}

function decodePart(p: string): string | null {
  try {
    const d = decodeURIComponent(p)
    return PART.test(d) ? d : null
  } catch {
    return null
  }
}

/** A table name is exactly three valid parts. */
function cleanTableName(raw: string): string | null {
  const parts = raw.split('.').map((p) => p.trim().replace(/^`|`$/g, ''))
  return parts.length === 3 && parts.every((p) => PART.test(p)) ? parts.join('.') : null
}

export function parseGenieAssets(input: {
  text: string
  queryItems: Array<{ sql?: string | null }>
  deepLink?: string | null
  conversationId: string
  workspaceHost: string
  /** false = GENIE_ONE_LINK_SOURCES=off: the text's links are not parsed */
  linkSources?: boolean
}): GenieAssetRefs {
  const text = typeof input.text === 'string' ? input.text : ''
  const host = String(input.workspaceHost || '')
  const refs: GenieAssetRefs = { agents: [], tables: [], threads: [], snippets: 0, deepLink: null, unclassified: 0 }
  const seenTables = new Set<string>()
  const addTable = (raw: string) => {
    const name = cleanTableName(raw)
    if (!name || seenTables.has(name.toLowerCase()) || refs.tables.length >= MAX_TABLES) return
    seenTables.add(name.toLowerCase())
    refs.tables.push(name)
  }

  // tables: every query item (not only the last), else every ```sql fence of the text
  const items = Array.isArray(input.queryItems) ? input.queryItems : []
  const sqls = items.map((i) => (typeof i?.sql === 'string' ? i.sql : '')).filter(Boolean)
  if (!sqls.length) {
    SQL_FENCE_RE.lastIndex = 0
    for (let m = SQL_FENCE_RE.exec(text); m && sqls.length < 20; m = SQL_FENCE_RE.exec(text)) sqls.push(m[1] ?? '')
  }
  for (const sql of sqls) for (const t of genieSqlTables(sql)) addTable(t)

  if (!host) return refs
  const deep = input.deepLink ? workspaceUrl(input.deepLink, host) : null
  if (deep) refs.deepLink = deep.href
  if (input.linkSources === false) return refs

  const current = String(input.conversationId || '').toLowerCase()
  const snippets = new Set<string>()
  let scanned = 0
  LINK_RE.lastIndex = 0
  for (let m = LINK_RE.exec(text); m && scanned < MAX_LINKS; m = LINK_RE.exec(text)) {
    scanned++
    const linkText = m[1] ?? ''
    const href = m[2] ?? ''
    const snip = SNIPPET_RE.exec(href)
    if (snip) {
      snippets.add(snip[1]!.toLowerCase())
      continue
    }
    const u = workspaceUrl(href, host)
    if (!u) continue // another host, another scheme, a relative link: not ours, not counted
    if (/^#embed-query/i.test(u.hash)) continue // the query result of this same conversation
    if (deep && u.href === deep.href) continue
    const segs = u.pathname.split('/').filter(Boolean)
    if (segs[0] === 'genie' && segs[1] === 'rooms' && segs.length === 3) {
      const id = (segs[2] ?? '').toLowerCase()
      if (HEX32.test(id) && !refs.agents.some((a) => a.spaceId === id) && refs.agents.length < MAX_AGENTS) refs.agents.push({ spaceId: id, linkText })
      continue
    }
    if (segs[0] === 'one' && segs[1] === 'chat' && segs[2] === 'threads' && segs.length === 4) {
      const id = (segs[3] ?? '').toLowerCase()
      if (HEX32.test(id) && id !== current && !refs.threads.some((t) => t.threadId === id) && refs.threads.length < MAX_THREADS) refs.threads.push({ threadId: id, linkText })
      continue
    }
    if (segs[0] === 'explore' && segs[1] === 'data') {
      if (segs.length === 5) {
        const parts = segs.slice(2).map(decodePart)
        if (parts.every((p): p is string => !!p)) addTable(parts.join('.'))
      }
      continue
    }
    refs.unclassified++
  }
  refs.snippets = snippets.size
  // the link text is only a fallback title: bound it here, the registry sanitizes it again
  for (const a of refs.agents) a.linkText = sanitizeLabel(a.linkText, 120)
  for (const t of refs.threads) t.linkText = sanitizeLabel(t.linkText, 120)
  return refs
}
