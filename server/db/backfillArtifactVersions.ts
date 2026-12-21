// Owner-run backfill of artifact versions (versioning-v7; design-versioning.md §3.4 option B, §5 item 3, §12 deltas c and d).
//
// Before 2.0 a chat edit of a deck, spreadsheet or document made a NEW row, so a revised artifact left a chain of copies. This command links those
// chains and gives every legacy row a first version. It is a data migration run by the owner (migrations after 0003 are DDL only), modelled on
// backfillUsage.ts: `node scripts/migrate.mjs backfill-artifact-versions [--apply | --undo]`.
//
// WHAT IT DOES (counts only, never content or titles)
//   Lineage    per assistant message, the successful artifact tool calls (create_*/update_*, in seq order, deduplicated by the stage's `sameAs`
//              rule of server/domains/artifacts/artifactPersist.ts) are zipped with the message's artifact blocks (which carry the stamped row ids, in order). A count
//              or kind mismatch skips that message. An `update_*` call's `<kind>_id` argument and the id stamped by the same message form an edge;
//              an edge must join two existing rows of the same chat and kind, otherwise it is dropped. There is NO title heuristic.
//   Chains     the connected rows of one kind. The newest row (highest id) is the identity. Its older rows' CURRENT content is copied onto it as
//              v1..vk (source `backfill`, sealed) and its own content is v(k+1); the older rows get `superseded_by = <newest>`. They are linked, never
//              merged or deleted. A chain whose newest row already has versions (created lazily since the upgrade, or a legacy-sealed row, delta d)
//              is only LINKED: it is never renumbered and nothing is copied onto it.
//   Remaining  every other non-superseded row with version_no = 0 gets v1 = head.
//   Skipped    a chain with a member that holds a live lease (tweak_claim_until in the future) is skipped whole and reported; so is a remaining
//              row with a live lease; so is a chain whose older copy has versions of its own (the user works on it: `skippedActiveChains`). The command sets no lease opt-out: it never sets the V1 legacy opt-out of the lease gate. It runs while holding the locks below, so
//              no lease can be taken between the check and the write.
//   Idempotent only rows with version_no = 0 are versioned, links are written only where they differ, and the version insert is
//              ON CONFLICT DO NOTHING on the unique key: a second --apply does 0 writes.
//   --undo     clears superseded_by and deletes the `backfill` versions, restoring version_no = 0 on the heads it versioned. A head that has a
//              version of its own made after the apply, whose backfill version a share lists, or that was autosaved since (head_dirty: the
//              backfill version is then the only copy of what the autosave replaced) is KEPT and reported; its chain stays linked. A leased
//              head or chain is skipped, as in apply.
//
// WHY THE OWNER. It reads and writes EVERY user's rows, which row-level security denies to the app role; FORCE ROW LEVEL SECURITY binds the table
// owner too, so inside ONE transaction, as the owner, it switches FORCE off on the tables it touches and back on before COMMIT (a rollback restores
// it). Those ALTERs take ACCESS EXCLUSIVE locks held until COMMIT: app queries on these tables wait for the whole run, a dry run included (it does the
// same work and rolls back). Run it once, off-hours. No owner rights: it refuses, changing nothing.
//
// THE HEAD TRIGGERS. The version row of a head UPDATE is written by the aipv_head_* triggers (0036), whose rules (a legacy row moves to version 1 or
// 2) cannot express "v1..vk copied from other rows". For the three UPDATE statements that move version_no it disables aipv_head_before/after on
// the three heads INSIDE the transaction (rolled back with it), after having checked the lease itself. Nothing else runs without the triggers.
// While they are off nothing else enforces what they guarantee, so before COMMIT the command PROVES it (verify()): contiguous version numbers, no open
// version, the latest version's hash equal to the row's, head_dirty false and phase idle (a stale non-idle phase with no live lease is first reset to idle on the touched heads and counted, `stalePhasesReset`), sound superseded_by links; and that exactly the 6 triggers
// are enabled again, by name. Any failure rolls the whole run back. No setting-based exemption is ever added to the triggers (design delta k).
import { consoleLogger } from '../log.ts'
import type { DbClient } from './pool.ts'
import { ownerRoleName } from './grants.ts'

export type BackfillMode = 'dry-run' | 'apply' | 'undo'
/** Counts only. Every value is a number (or the mode): nothing here can carry an artifact's content or title. */
export interface BackfillReport {
  mode: BackfillMode
  /** chains that have work to do (a chain already done counts 0) */
  chains: number
  /** of those: the newest row already has versions, so the chain is only linked */
  linkOnlyChains: number
  /** older rows that will get superseded_by */
  olderRowsToLink: number
  /** heads that go from version_no 0 to their version (chain heads and remaining rows) */
  headsToSeal: number
  /** version rows to insert (chain history, chain heads and remaining rows) */
  versionsToWrite: number
  /** chains skipped because a member holds a live lease */
  skippedLeasedChains: number
  /** remaining rows skipped because they hold a live lease */
  skippedLeasedRows: number
  /** assistant messages skipped: the artifact tool calls and artifact blocks do not pair one to one */
  skippedMessages: number
  /** edges dropped: an end is missing or in another chat */
  droppedEdges: number
  /** chains skipped because an older copy has versions of its own (the user is working on it) */
  skippedActiveChains: number
  /** undo: heads kept because they have a version of their own, a share lists a backfill version, or they were autosaved since */
  keptHeads: number
  /** heads whose stale non-idle version_phase (no live lease) was reset to idle (the C1 invariant: every touched head commits idle) */
  stalePhasesReset: number
  /** milliseconds the ACCESS EXCLUSIVE locks were held (acquisition to the end of the transaction); a dry run holds them too */
  lockHeldMs: number
  /** rows written (inserted, updated or deleted); 0 in a dry run */
  writes: number
}

type Log = { log: (...a: unknown[]) => void }
/** Test-only seams: `afterPlan` runs after the plan is read, `afterWrites` while the head triggers are still off (before they are re-enabled). */
export interface Hooks {
  afterPlan?: (c: DbClient) => Promise<void>
  afterWrites?: (c: DbClient) => Promise<void>
}
type Row = Record<string, any> // any: a row of an ad-hoc query: the callers read named columns

export type Kind = 'deck' | 'spreadsheet' | 'document'
const KINDS: readonly Kind[] = ['deck', 'spreadsheet', 'document']
const TABLE: Record<Kind, string> = { deck: 'chat_decks', spreadsheet: 'chat_spreadsheets', document: 'chat_documents' }
const BLOCK_TYPE: Record<Kind, string> = { deck: 'deck-html', spreadsheet: 'spreadsheet', document: 'document' }
const TOOL_KIND: Record<string, { kind: Kind; action: 'create' | 'update' }> = Object.fromEntries(
  KINDS.flatMap((kind) => (['create', 'update'] as const).map((action) => [`${action}_${kind}`, { kind, action }]))
)
const LOCK_TIMEOUT = '10s'
// repeated in every UPDATE of an artifact row: the lease gate is off while the triggers are, so the statement says it itself (design delta k)
const NO_LEASE = '(tweak_claim IS NULL OR tweak_claim_until IS NULL OR tweak_claim_until <= now())'
const BIGINT_MAX = 9223372036854775807n

export const BACKFILL_TABLES = Object.freeze([...Object.values(TABLE), 'artifact_versions', 'share_versions', 'chat_messages', 'chat_tool_calls'])

async function one(c: DbClient, sql: string, params?: unknown[]): Promise<Row> {
  return (await c.query(sql, params)).rows[0] as Row
}

// the same canonical id the update tools accept (server/domains/artifacts/artifactTools.ts canonicalRowId)
function canonicalId(raw: unknown): string | null {
  const text = typeof raw === 'number' ? (Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : '') : typeof raw === 'string' ? raw.trim() : ''
  if (!/^\d{1,40}$/.test(text)) return null
  const n = BigInt(text)
  return n <= BIGINT_MAX ? n.toString() : null
}

// ---- lineage (pure) ----------------------------------------------------------------------

export interface ToolCall {
  tool: string
  argsKey: string
  srcId: unknown
  title: unknown
}
export interface ArtifactBlock {
  type: string
  id: unknown
}
export interface Edge {
  kind: Kind
  from: string
  to: string
}

/**
 * The edges one assistant message gives, or null when its artifact tool calls and artifact blocks do not pair one to one (count, kind or a missing
 * stamped id). The calls follow the turn stage (artifactPersist.ts): the same call twice is one artifact, and a later call with the same `sameAs`
 * (an update of the same source, a create of the same title) replaces the earlier one in place.
 */
export function messageEdges(calls: ToolCall[], blocks: ArtifactBlock[]): Edge[] | null {
  const staged: Array<{ kind: Kind; action: 'create' | 'update'; src: string | null }> = []
  const byKey = new Set<string>()
  const bySame = new Map<string, number>()
  for (const call of calls) {
    const t = TOOL_KIND[call.tool]
    if (!t) continue
    const key = `${call.tool}:${call.argsKey}`
    if (byKey.has(key)) continue
    byKey.add(key)
    const src = t.action === 'update' ? canonicalId(call.srcId) : null
    const title = typeof call.title === 'string' ? call.title.replace(/\s+/g, ' ').trim().toLowerCase() : ''
    const same = t.action === 'update' ? (src != null ? `${t.kind}:update:${src}` : null) : title ? `${t.kind}:create:${title}` : null
    const at = same != null ? bySame.get(same) : undefined
    if (at != null) {
      staged[at] = { ...t, src }
      continue
    }
    if (same != null) bySame.set(same, staged.length)
    staged.push({ ...t, src })
  }
  if (staged.length !== blocks.length) return null
  const edges: Edge[] = []
  for (let i = 0; i < staged.length; i++) {
    const s = staged[i]!
    const b = blocks[i]!
    const to = canonicalId(b.id)
    if (b.type !== BLOCK_TYPE[s.kind] || to == null) return null
    if (s.action === 'update') {
      // an update whose source id the tool refused to read cannot have produced a stamped block
      if (s.src == null) return null
      edges.push({ kind: s.kind, from: s.src, to })
    }
  }
  return edges
}

interface Member {
  id: string
  sessionId: string
  versionNo: number
  supersededBy: string | null
  leased: boolean
  /** the stored phase (it means something only while a lease is live; a stale one is normalized on the heads the run touches) */
  phase: string
}

/** Connected components of the edges (union-find), each as its member ids sorted ascending. Only components of two or more rows. */
export function components(edges: Array<[string, string]>): string[][] {
  const parent = new Map<string, string>()
  const find = (x: string): string => {
    let r = x
    while (parent.get(r) !== r) r = parent.get(r)!
    while (parent.get(x) !== r) {
      const n = parent.get(x)!
      parent.set(x, r)
      x = n
    }
    return r
  }
  for (const [a, b] of edges) {
    for (const x of [a, b]) if (!parent.has(x)) parent.set(x, x)
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(ra, rb)
  }
  const groups = new Map<string, string[]>()
  for (const x of parent.keys()) {
    const r = find(x)
    ;(groups.get(r) ?? groups.set(r, []).get(r)!).push(x)
  }
  const idOrder = (a: string, b: string) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)
  return [...groups.values()].filter((g) => g.length > 1).map((g) => g.sort(idOrder))
}

// ---- the plan (read only) ----------------------------------------------------------------

interface Chain {
  kind: Kind
  head: string
  older: string[]
  linkOnly: boolean
  /** older rows whose superseded_by is not yet the head */
  toLink: string[]
  /** per row of [...older, head]: the version number of the row it was edited from (the lineage), or null for the root */
  base: Array<number | null>
}
interface Plan {
  report: Omit<BackfillReport, 'mode' | 'writes' | 'keptHeads' | 'lockHeldMs'>
  chains: Chain[]
  /** per kind: the rows that get v1 = head */
  singles: Record<Kind, string[]>
}

async function readEdges(c: DbClient): Promise<{ edges: Edge[]; skippedMessages: number }> {
  const calls = await c.query(
    `SELECT tc.message_id::text AS message_id, tc.tool_name AS tool, md5(tc.arguments::text) AS args_key,
            CASE tc.tool_name WHEN 'update_deck' THEN tc.arguments -> 'deck_id' WHEN 'update_spreadsheet' THEN tc.arguments -> 'spreadsheet_id'
                              WHEN 'update_document' THEN tc.arguments -> 'document_id' END AS src_id,
            tc.arguments -> 'title' AS title
       FROM chat_tool_calls tc
      WHERE tc.status = 'ok' AND tc.tool_name = ANY ($1::text[])
      ORDER BY tc.message_id, tc.seq, tc.id`,
    [Object.keys(TOOL_KIND)]
  )
  const byMessage = new Map<string, ToolCall[]>()
  for (const r of calls.rows) {
    const list = byMessage.get(r.message_id) ?? byMessage.set(r.message_id, []).get(r.message_id)!
    list.push({ tool: r.tool, argsKey: r.args_key, srcId: r.src_id, title: r.title })
  }
  const edges: Edge[] = []
  let skippedMessages = 0
  const ids = [...byMessage.keys()]
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000)
    // only the type and the stamped id of each artifact block leave the database, never a slide or a cell
    const msgs = await c.query(
      `SELECT m.id::text AS id,
              coalesce((SELECT jsonb_agg(jsonb_build_object('type', e.b ->> 'type',
                                                            'id', CASE e.b ->> 'type' WHEN 'deck-html' THEN e.b -> 'deckId' WHEN 'spreadsheet' THEN e.b -> 'spreadsheetId'
                                                                                     WHEN 'document' THEN e.b -> 'documentId' END) ORDER BY e.ord)
                          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.blocks) = 'array' THEN m.blocks ELSE '[]'::jsonb END) WITH ORDINALITY AS e(b, ord)
                         WHERE e.b ->> 'type' IN ('deck-html', 'spreadsheet', 'document')), '[]'::jsonb) AS arts
         FROM chat_messages m WHERE m.id = ANY ($1::bigint[])`,
      [chunk]
    )
    const seen = new Set<string>()
    for (const m of msgs.rows) {
      seen.add(m.id)
      const got = messageEdges(byMessage.get(m.id) ?? [], m.arts as ArtifactBlock[])
      if (got) edges.push(...got)
      else skippedMessages++
    }
    // a message with tool calls but no blocks at all (SQL NULL, or not an array) reads as zero blocks: messageEdges() calls it a mismatch and it is counted
  }
  return { edges, skippedMessages }
}

async function readMembers(c: DbClient, kind: Kind): Promise<Map<string, Member>> {
  const r = await c.query(
    `SELECT id::text AS id, session_id::text AS session_id, version_no, superseded_by::text AS superseded_by,
            (tweak_claim IS NOT NULL AND tweak_claim_until IS NOT NULL AND tweak_claim_until > now()) AS leased, version_phase AS phase
       FROM ${TABLE[kind]}`
  )
  const out = new Map<string, Member>()
  for (const x of r.rows) out.set(x.id, { id: x.id, sessionId: x.session_id, versionNo: Number(x.version_no), supersededBy: x.superseded_by, leased: x.leased === true, phase: String(x.phase) })
  return out
}

async function plan(c: DbClient): Promise<Plan> {
  const { edges, skippedMessages } = await readEdges(c)
  const report = { chains: 0, linkOnlyChains: 0, olderRowsToLink: 0, headsToSeal: 0, versionsToWrite: 0, skippedLeasedChains: 0, skippedLeasedRows: 0, skippedActiveChains: 0, stalePhasesReset: 0, skippedMessages, droppedEdges: 0 }
  const chains: Chain[] = []
  const singles: Record<Kind, string[]> = { deck: [], spreadsheet: [], document: [] }
  for (const kind of KINDS) {
    const members = await readMembers(c, kind)
    const valid: Array<[string, string]> = []
    // the row each row was edited FROM (several sources: the latest one)
    const parent = new Map<string, string>()
    const seenEdge = new Set<string>()
    for (const e of edges) {
      if (e.kind !== kind) continue
      const from = members.get(e.from)
      const to = members.get(e.to)
      if (!from || !to || from.sessionId !== to.sessionId || e.from === e.to) {
        report.droppedEdges++
        continue
      }
      const key = `${e.from}>${e.to}`
      if (seenEdge.has(key)) continue
      seenEdge.add(key)
      valid.push([e.from, e.to])
      const had = parent.get(e.to)
      if (had === undefined || BigInt(e.from) > BigInt(had)) parent.set(e.to, e.from)
    }
    const inChain = new Set<string>()
    for (const ids of components(valid)) {
      for (const id of ids) inChain.add(id)
      const head = ids[ids.length - 1]!
      const older = ids.slice(0, -1)
      const h = members.get(head)!
      const linkOnly = h.versionNo > 0
      const toLink = older.filter((id) => members.get(id)!.supersededBy !== head)
      // a chain already done is not reported again
      if (linkOnly && !toLink.length) continue
      if (ids.some((id) => members.get(id)!.leased)) {
        report.skippedLeasedChains++
        continue
      }
      // an older copy with versions of its own is one the user works on: hiding it would take it out of the lists
      if (older.some((id) => members.get(id)!.versionNo > 0)) {
        report.skippedActiveChains++
        continue
      }
      const rows = [...older, head]
      const base = rows.map((id) => {
        const from = parent.get(id)
        const at = from === undefined ? -1 : rows.indexOf(from)
        return at >= 0 ? at + 1 : null
      })
      report.chains++
      report.olderRowsToLink += toLink.length
      if (linkOnly) {
        report.linkOnlyChains++
      } else {
        report.headsToSeal++
        report.versionsToWrite += rows.length
        if (h.phase !== 'idle') report.stalePhasesReset++
      }
      chains.push({ kind, head, older, linkOnly, toLink, base })
    }
    for (const m of members.values()) {
      if (inChain.has(m.id) || m.versionNo !== 0 || m.supersededBy != null) continue
      if (m.leased) {
        report.skippedLeasedRows++
        continue
      }
      singles[kind].push(m.id)
      if (m.phase !== 'idle') report.stalePhasesReset++
      report.headsToSeal++
      report.versionsToWrite++
    }
  }
  return { report, chains, singles }
}

// ---- the writes --------------------------------------------------------------------------

// One version row copied from a head row (`src`) onto an artifact (`target`) as `no`: the same content, hash and byte count the head trigger writes.
function copyVersionsSql(kind: Kind): string {
  return `INSERT INTO artifact_versions (artifact_kind, artifact_id, session_id, version_no, title, content, content_bytes, content_sha256, source, base_version_no, created_by, created_at, sealed_at)
          SELECT '${kind}', p.target, r.session_id, p.no, left(r.title, 300), b.body, octet_length(b.body::text),
                 encode(sha256(convert_to(r.title || E'\\n' || b.body::text, 'UTF8')), 'hex'), 'backfill',
                 p.base, lower(r.user_email), coalesce(r.updated_at, r.created_at, now()), coalesce(r.updated_at, r.created_at, now())
            FROM unnest($1::bigint[], $2::bigint[], $3::int[], $4::int[]) AS p(src, target, no, base)
            JOIN ${TABLE[kind]} r ON r.id = p.src
           CROSS JOIN LATERAL (SELECT ai_prism.aipv_body('${kind}', to_jsonb(r)) AS body) b
          ON CONFLICT (artifact_kind, artifact_id, version_no) DO NOTHING`
}

async function applyPlan(c: DbClient, p: Plan): Promise<{ writes: number; stalePhasesReset: number }> {
  let writes = 0
  let stalePhasesReset = 0
  for (const kind of KINDS) {
    const src: string[] = []
    const target: string[] = []
    const no: number[] = []
    const base: Array<number | null> = []
    const heads: string[] = []
    const headNo: number[] = []
    const link: string[] = []
    const linkTo: string[] = []
    for (const ch of p.chains.filter((x) => x.kind === kind)) {
      for (const id of ch.toLink) {
        link.push(id)
        linkTo.push(ch.head)
      }
      if (ch.linkOnly) continue
      const rows = [...ch.older, ch.head]
      rows.forEach((id, i) => {
        src.push(id)
        target.push(ch.head)
        no.push(i + 1)
        base.push(ch.base[i] ?? null)
      })
      heads.push(ch.head)
      headNo.push(rows.length)
    }
    for (const id of p.singles[kind]) {
      src.push(id)
      target.push(id)
      no.push(1)
      base.push(null)
      heads.push(id)
      headNo.push(1)
    }
    if (src.length) writes += (await c.query(copyVersionsSql(kind), [src, target, no, base])).rowCount ?? 0
    if (heads.length) {
      writes +=
        (
          await c.query(
            `UPDATE ${TABLE[kind]} t SET version_no = p.no FROM unnest($1::bigint[], $2::int[]) AS p(id, no) WHERE t.id = p.id AND t.version_no = 0 AND ${NO_LEASE}`,
            [heads, headNo]
          )
        ).rowCount ?? 0
    }
    if (heads.length) {
      // a stale non-idle phase (the lease lapsed or was released without resetting it) must not be committed on a head this run versions (C1)
      const reset = (await c.query(`UPDATE ${TABLE[kind]} SET version_phase = 'idle' WHERE id = ANY ($1::bigint[]) AND version_phase <> 'idle' AND ${NO_LEASE}`, [heads])).rowCount ?? 0
      writes += reset
      stalePhasesReset += reset
    }
    if (link.length) {
      writes +=
        (
          await c.query(
            `UPDATE ${TABLE[kind]} t SET superseded_by = p.head FROM unnest($1::bigint[], $2::bigint[]) AS p(id, head)
              WHERE t.id = p.id AND t.superseded_by IS DISTINCT FROM p.head AND ${NO_LEASE}`,
            [link, linkTo]
          )
        ).rowCount ?? 0
    }
  }
  return { writes, stalePhasesReset }
}

type Touched = Record<Kind, string[]>
const noneTouched = (): Touched => ({ deck: [], spreadsheet: [], document: [] })

interface UndoResult {
  writes: number
  stalePhasesReset: number
  keptHeads: number
  skippedLeasedChains: number
  skippedLeasedRows: number
  touched: Touched
}

async function undoAll(c: DbClient): Promise<UndoResult> {
  const out: UndoResult = { writes: 0, stalePhasesReset: 0, keptHeads: 0, skippedLeasedChains: 0, skippedLeasedRows: 0, touched: noneTouched() }
  for (const kind of KINDS) {
    const members = await readMembers(c, kind)
    // the heads that hold backfill versions, and whether each may be restored
    const heads = await c.query(
      `SELECT v.artifact_id::text AS id,
              bool_or(v.source <> 'backfill') AS has_own,
              EXISTS (SELECT 1 FROM share_versions sv JOIN artifact_versions b ON b.id = sv.version_id
                       WHERE b.artifact_kind = $1 AND b.artifact_id = v.artifact_id AND b.source = 'backfill') AS shared,
              coalesce((SELECT d.head_dirty FROM ${TABLE[kind]} d WHERE d.id = v.artifact_id), false) AS dirty
         FROM artifact_versions v
        WHERE v.artifact_kind = $1
          AND v.artifact_id IN (SELECT artifact_id FROM artifact_versions WHERE artifact_kind = $1 AND source = 'backfill')
        GROUP BY v.artifact_id`,
      [kind]
    )
    // the chains: every head some row points at, and every head that holds backfill versions
    const linked = new Map<string, string[]>()
    for (const m of members.values()) if (m.supersededBy != null) (linked.get(m.supersededBy) ?? linked.set(m.supersededBy, []).get(m.supersededBy)!).push(m.id)
    const universe = new Set<string>([...linked.keys(), ...heads.rows.map((h) => h.id as string)])
    const skip = new Set<string>()
    for (const h of universe) {
      const group = [h, ...(linked.get(h) ?? [])]
      if (!group.some((id) => members.get(id)?.leased)) continue
      skip.add(h)
      if (linked.get(h)?.length) out.skippedLeasedChains++
      else out.skippedLeasedRows++
    }
    const restore: string[] = []
    const keep: string[] = []
    for (const h of heads.rows) {
      if (skip.has(h.id)) continue
      // kept: a version of its own, a share lists a backfill version, or autosaved edits whose pre-edit content only the backfill version holds
      ;(h.has_own || h.shared || h.dirty ? keep : restore).push(h.id)
    }
    out.keptHeads += keep.length
    if (restore.length) {
      out.writes += (await c.query(`DELETE FROM artifact_versions WHERE artifact_kind = $1 AND artifact_id = ANY ($2::bigint[]) AND source = 'backfill'`, [kind, restore])).rowCount ?? 0
      // the heads undo restores leave idle, like the heads apply versions (C1); a kept or skipped head is not touched at all
      const reset = (await c.query(`UPDATE ${TABLE[kind]} SET version_phase = 'idle' WHERE id = ANY ($1::bigint[]) AND version_phase <> 'idle' AND ${NO_LEASE}`, [restore])).rowCount ?? 0
      out.writes += reset
      out.stalePhasesReset += reset
      out.writes +=
        (await c.query(`UPDATE ${TABLE[kind]} SET version_no = 0, head_dirty = false WHERE id = ANY ($1::bigint[]) AND version_no > 0 AND ${NO_LEASE}`, [restore])).rowCount ?? 0
      out.touched[kind].push(...restore)
    }
    // superseded_by is set only by this command: clear it, except on the chains of a kept or skipped head
    out.writes +=
      (
        await c.query(
          `UPDATE ${TABLE[kind]} SET superseded_by = NULL WHERE superseded_by IS NOT NULL AND NOT (superseded_by = ANY ($1::bigint[])) AND ${NO_LEASE}`,
          [[...keep, ...skip]]
        )
      ).rowCount ?? 0
  }
  return out
}

/**
 * What the head triggers would have guaranteed, proven while they are off (design delta k): for every artifact touched, contiguous version numbers
 * 1..version_no with none open (0 versions for a restored row), a latest version whose hash equals the row's (the aipv_head_after formula), head_dirty
 * false and version_phase idle (a stale phase on a touched head is reset to idle first, and counted); and every superseded_by points at a row of the same chat that is not itself superseded. Throws a counts-only error.
 */
async function verify(c: DbClient, touched: Touched): Promise<void> {
  const bad: string[] = []
  for (const kind of KINDS) {
    const ids = touched[kind]
    if (ids.length) {
      const r = await c.query(
        `SELECT t.id FROM ${TABLE[kind]} t
           LEFT JOIN LATERAL (SELECT count(*)::int AS n, min(version_no) AS lo, max(version_no) AS hi, coalesce(bool_or(sealed_at IS NULL), false) AS open
                                FROM artifact_versions v WHERE v.artifact_kind = $1 AND v.artifact_id = t.id) s ON true
          WHERE t.id = ANY ($2::bigint[])
            AND (CASE WHEN t.version_no = 0 THEN s.n <> 0 OR t.version_phase <> 'idle'
                      ELSE s.n <> t.version_no OR s.lo <> 1 OR s.hi <> t.version_no OR s.open OR t.head_dirty
                           OR t.version_phase <> 'idle' -- no lease exception: a touched head is never live (it was skipped), so it commits idle
                           OR NOT EXISTS (SELECT 1 FROM artifact_versions v
                                           WHERE v.artifact_kind = $1 AND v.artifact_id = t.id AND v.version_no = t.version_no
                                             AND v.content_sha256 = encode(sha256(convert_to(t.title || E'\n' || ai_prism.aipv_body($1, to_jsonb(t))::text, 'UTF8')), 'hex'))
                 END)`,
        [kind, ids]
      )
      if (r.rows.length) bad.push(`${r.rows.length} ${kind}(s) with inconsistent versions`)
    }
    const links = await c.query(
      `SELECT a.id FROM ${TABLE[kind]} a LEFT JOIN ${TABLE[kind]} b ON b.id = a.superseded_by
        WHERE a.superseded_by IS NOT NULL AND (b.id IS NULL OR b.id = a.id OR b.session_id <> a.session_id OR b.superseded_by IS NOT NULL)`
    )
    if (links.rows.length) bad.push(`${links.rows.length} ${kind}(s) with an unsound superseded_by`)
  }
  if (bad.length) throw new Error(`backfill-artifact-versions: consistency check failed (${bad.join('; ')}); rolled back, nothing was written`)
}

const q = (role: string) => `"${role.replace(/"/g, '""')}"`

/**
 * Runs the backfill. `mode`: 'dry-run' (the default: the same work, rolled back), 'apply' or 'undo'. Returns counts only.
 * Throws, changing nothing, without the owner's rights or without migration 0036.
 */
export async function backfillArtifactVersions(
  c: DbClient,
  { mode = 'dry-run', owner = ownerRoleName(), log = consoleLogger, hooks = {} }: { mode?: BackfillMode; owner?: string; log?: Log; hooks?: Hooks } = {}
): Promise<BackfillReport> {
  if (mode !== 'dry-run' && mode !== 'apply' && mode !== 'undo') throw new Error(`backfill-artifact-versions: unknown mode ${String(mode)}`)
  await c.query('SET search_path TO ai_prism, public')
  await c.query('BEGIN')
  try {
    await c.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
    const canSet = await one(
      c,
      `SELECT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                       WHERE g.rolname = $1 AND m.member = (SELECT oid FROM pg_roles WHERE rolname = current_user) AND m.set_option) AS ok`,
      [owner]
    )
    if (canSet.ok) await c.query(`SET LOCAL ROLE ${q(owner)}`)
    if (!(await one(c, `SELECT to_regclass('ai_prism.artifact_versions') IS NOT NULL AS ok`)).ok) {
      throw new Error('backfill-artifact-versions: migration 0036 (artifact versions) is not applied; run `node scripts/migrate.mjs up` first')
    }
    const rights = await one(
      c,
      `SELECT bool_and(pg_has_role(current_user, c.relowner, 'USAGE')) AS ok
         FROM pg_class c WHERE c.relnamespace = to_regnamespace('ai_prism') AND c.relname = ANY ($1)`,
      [BACKFILL_TABLES]
    )
    if (!rights?.ok) {
      throw new Error(
        `backfill-artifact-versions: ${(await one(c, 'SELECT current_user AS me')).me} does not own the artifact tables ` +
          '(run it as the deploying identity, a member of the owner role, after `migrate.mjs up`)'
      )
    }
    // the locks are held from here to the end of the transaction (taken in this order, before any trigger is touched)
    const lockedAt = Date.now()
    for (const t of BACKFILL_TABLES) await c.query(`ALTER TABLE ai_prism.${t} NO FORCE ROW LEVEL SECURITY`)

    const report: BackfillReport = { mode, chains: 0, linkOnlyChains: 0, olderRowsToLink: 0, headsToSeal: 0, versionsToWrite: 0, skippedLeasedChains: 0, skippedLeasedRows: 0, skippedActiveChains: 0, skippedMessages: 0, droppedEdges: 0, keptHeads: 0, stalePhasesReset: 0, lockHeldMs: 0, writes: 0 }
    const heads = Object.values(TABLE)
    // the version_no UPDATEs below are the one thing the head triggers cannot express; see the header
    const triggers = async (state: 'DISABLE' | 'ENABLE') => {
      for (const t of heads) for (const trg of ['aipv_head_before', 'aipv_head_after']) await c.query(`ALTER TABLE ai_prism.${t} ${state} TRIGGER ${trg}`)
    }
    let touched = noneTouched()
    if (mode === 'undo') {
      await triggers('DISABLE')
      const u = await undoAll(c)
      await hooks.afterWrites?.(c)
      await triggers('ENABLE')
      report.writes = u.writes
      report.keptHeads = u.keptHeads
      report.stalePhasesReset = u.stalePhasesReset
      report.skippedLeasedChains = u.skippedLeasedChains
      report.skippedLeasedRows = u.skippedLeasedRows
      touched = u.touched
    } else {
      const p = await plan(c)
      Object.assign(report, p.report)
      await hooks.afterPlan?.(c)
      if (mode === 'apply') {
        await triggers('DISABLE')
        const applied = await applyPlan(c, p)
        report.writes = applied.writes
        report.stalePhasesReset = applied.stalePhasesReset
        await hooks.afterWrites?.(c)
        await triggers('ENABLE')
        for (const ch of p.chains) if (!ch.linkOnly) touched[ch.kind].push(ch.head)
        for (const k of KINDS) touched[k].push(...p.singles[k])
      }
    }
    // exactly the 6 triggers this command disabled are enabled again, by name and table (a dropped one would pass a "none disabled" check)
    const enabled = await one(
      c,
      `SELECT count(*)::int AS n FROM pg_trigger
        WHERE tgname IN ('aipv_head_before', 'aipv_head_after') AND tgrelid = ANY ($1::regclass[]) AND tgenabled = 'O' AND NOT tgisinternal`,
      [heads.map((t) => `ai_prism.${t}`)]
    )
    if (enabled.n !== 6) throw new Error(`backfill-artifact-versions: ${enabled.n} of the 6 head triggers are enabled; rolled back`)
    await verify(c, touched)
    for (const t of BACKFILL_TABLES) await c.query(`ALTER TABLE ai_prism.${t} FORCE ROW LEVEL SECURITY`)
    if (mode === 'dry-run') {
      await c.query('ROLLBACK')
      report.writes = 0
    } else {
      await c.query('COMMIT')
    }
    report.lockHeldMs = Date.now() - lockedAt
    log.log(
      `backfill-artifact-versions ${mode}: ${report.chains} chains (${report.linkOnlyChains} link-only), ${report.olderRowsToLink} older rows to link, ` +
        `${report.headsToSeal} heads to seal, ${report.versionsToWrite} versions to write, skipped: ${report.skippedLeasedChains} leased chains, ` +
        `${report.skippedLeasedRows} leased rows, ${report.skippedActiveChains} active chains, ${report.stalePhasesReset} stale phases reset, ${report.skippedMessages} messages, ${report.droppedEdges} edges; kept ${report.keptHeads}; writes ${report.writes}; locks held ${report.lockHeldMs} ms`
    )
    return report
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  }
}
