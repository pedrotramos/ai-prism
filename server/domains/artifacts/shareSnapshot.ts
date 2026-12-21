// The snapshot of a chat or an artifact (ui-polish-r3 SH5, design §2 "Snapshot shape"): pure and bounded.
//
//   { v: 1, messages: [{ role, content, blocks, sources, sentBy, createdAt, toolCalls: [{ name, label, status, durationMs, args, result }] }],
//     artifacts: [{ kind, id, title, body }], images: [imageId] }
//
// Built only from what the SHARER may share: the active variant of every answer (the version carousel's other siblings are not sent), no
// reasoning trace, no chart candidates, no compaction internals, no attachment text, no `rows` or `explorerUrl` of a source. A tool call
// keeps its name, label, status and duration; its raw `args` and `result` are null unless the sharer opted in AND the admin policy is
// 'owner_choice' (sharing.toolPayloads) AND the call is of a turn she sent herself (a payload is author-only, even for the owner of a
// chat other people posted in; the thread the caller read is already scoped that way, `payloadHidden`, and this is the second check).
//
// An image is a file on a UC Volume. Its storage path is kept in the stored JSON under `_imageFiles` (server side only: a recipient cannot
// read the owner's chat_images row, so the route resolves the file from here) and is removed by publicSnapshot before anything leaves.
export const SHARE_SNAPSHOT_MAX_BYTES = 25 * 1024 * 1024

export class SnapshotTooLargeError extends Error {
  readonly bytes: number
  readonly limit: number
  constructor(bytes: number, limit: number) {
    super(`the snapshot is ${bytes} bytes, over the limit of ${limit}`)
    this.name = 'SnapshotTooLargeError'
    this.bytes = bytes
    this.limit = limit
  }
}

type Json = unknown

export interface SnapshotToolCall {
  name: string
  label: string | null
  status: string | null
  durationMs: number | null
  args: Json
  result: Json
}
export interface SnapshotMessage {
  role: string
  content: string
  blocks: Json
  sources: Record<string, unknown>[]
  sentBy: string | null
  createdAt: string | null
  toolCalls: SnapshotToolCall[]
}
export interface SnapshotArtifact {
  kind: 'deck' | 'spreadsheet' | 'document' | 'image'
  id: string
  title: string
  body: Json
}
export interface ShareSnapshot {
  v: 1
  messages: SnapshotMessage[]
  artifacts: SnapshotArtifact[]
  images: string[]
  /** server-side only (never in publicSnapshot): the volume file of each image id above */
  _imageFiles?: Record<string, { volumePath: string; contentType: string }>
}

/** A message as db.listMessages returns it (the active variant; `variants`, `reasoning`, `media_processing`... are ignored). */
export interface ThreadMessage {
  role?: unknown
  content?: unknown
  blocks?: unknown
  sources?: unknown
  sent_by?: unknown
  created_at?: unknown
  tool_calls?: { name?: unknown; label?: unknown; status?: unknown; durationMs?: unknown; args?: unknown; result?: unknown; payloadHidden?: unknown }[] | null
  [other: string]: unknown
}
export interface ArtifactInput extends SnapshotArtifact {
  /** an image's file on the volume */
  file?: { volumePath: string; contentType: string }
}

export interface BuildInput {
  sharer: string
  messages: readonly ThreadMessage[]
  artifacts: readonly ArtifactInput[]
  includeToolPayloads: boolean
  /** the admin policy: sharing.toolPayloads === 'owner_choice' */
  payloadsAllowed: boolean
  maxBytes?: number
}

const norm = (v: unknown): string => String(v ?? '').trim().toLowerCase()
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : null)

// the source keys that never leave: the row count and the link to the owner's workspace
const SOURCE_DROP = new Set(['rows', 'explorerUrl'])
function cleanSources(v: unknown): Record<string, unknown>[] {
  if (!Array.isArray(v)) return []
  return v
    .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object' && !Array.isArray(s))
    .map((s) => Object.fromEntries(Object.entries(s).filter(([k]) => !SOURCE_DROP.has(k))))
}

/** Freezes the thread and the artifacts into the stored snapshot. Throws SnapshotTooLargeError over `maxBytes`. */
export function buildSnapshot(input: BuildInput): { snapshot: ShareSnapshot; bytes: number } {
  const sharer = norm(input.sharer)
  const wantPayloads = input.includeToolPayloads === true && input.payloadsAllowed === true
  const messages: SnapshotMessage[] = input.messages.map((m) => {
    const author = m.sent_by == null ? null : norm(m.sent_by)
    const mine = author === null || author === sharer
    return {
      role: String(m.role ?? ''),
      content: str(m.content) ?? '',
      blocks: m.blocks ?? null,
      sources: cleanSources(m.sources),
      sentBy: m.sent_by == null ? null : String(m.sent_by),
      createdAt: iso(m.created_at),
      toolCalls: (Array.isArray(m.tool_calls) ? m.tool_calls : []).map((t) => {
        const keep = wantPayloads && mine && t.payloadHidden !== true
        return {
          name: String(t.name ?? ''),
          label: str(t.label),
          status: str(t.status),
          durationMs: typeof t.durationMs === 'number' ? t.durationMs : null,
          args: keep ? (t.args ?? null) : null,
          result: keep ? (t.result ?? null) : null,
        }
      }),
    }
  })
  const artifacts: SnapshotArtifact[] = input.artifacts.map((a) => ({ kind: a.kind, id: String(a.id), title: a.title, body: a.body }))
  const images = input.artifacts.filter((a) => a.kind === 'image').map((a) => String(a.id))
  const files: Record<string, { volumePath: string; contentType: string }> = {}
  for (const a of input.artifacts) if (a.kind === 'image' && a.file) files[String(a.id)] = { volumePath: a.file.volumePath, contentType: a.file.contentType }
  const snapshot: ShareSnapshot = { v: 1, messages, artifacts, images, ...(Object.keys(files).length ? { _imageFiles: files } : {}) }
  const bytes = Buffer.byteLength(JSON.stringify(snapshot))
  const limit = input.maxBytes ?? SHARE_SNAPSHOT_MAX_BYTES
  if (bytes > limit) throw new SnapshotTooLargeError(bytes, limit)
  return { snapshot, bytes }
}

/** What a recipient is sent: the snapshot without anything server side (the volume paths of its images). */
export function publicSnapshot(snapshot: unknown): Omit<ShareSnapshot, '_imageFiles'> {
  const { _imageFiles: _drop, ...rest } = (snapshot ?? {}) as ShareSnapshot
  return rest
}

/** The volume file of image `imageId`, only for an id the snapshot lists; null for anything else (a path is never taken from the client). */
export function snapshotImageFile(snapshot: unknown, imageId: unknown): { volumePath: string; contentType: string } | null {
  const s = snapshot as ShareSnapshot | null
  if (!s || typeof imageId !== 'string' || !Array.isArray(s.images) || !s.images.includes(imageId)) return null
  const files = s._imageFiles
  if (!files || !Object.hasOwn(files, imageId)) return null
  return files[imageId] ?? null
}

/** The value `acknowledgedSources` must match, as a set: kind:label of each data source. */
export const acknowledgmentKeys = (sources: readonly { kind: string; label: string }[]): string[] => sources.map((d) => `${d.kind}:${d.label}`)
