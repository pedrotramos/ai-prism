// Unity Catalog skills, the source adapter (SK1, admin side).
//
// A skill is a folder `/Skills/<catalog>/<schema>/<skill>/` holding a SKILL.md (YAML frontmatter with `name` and `description`,
// then the instructions). The spike (.megabrain/ui-polish-r3/spike-uc-skills-scope.md) measured what the app can reach:
//   - the user's OBO token CANNOT call the UC skills metadata API (list / get / effective-permissions answer 403 with every
//     valid `user_api_scopes` value), but it CAN use the Files API under /Skills/... with the `files` scope;
//   - so discovery and the SKILL.md read go through the FILES API with the caller's own token (UC enforces who may read);
//   - metadata (etag, description) is read by the APP SERVICE PRINCIPAL from the skills API when that answers, and otherwise
//     comes from the SKILL.md frontmatter. Neither is trusted for change detection: the pin is OUR sha256 of SKILL.md.
//
// The same interface also fronts a plain UC Volume folder of SKILL.md folders (the fallback when the skills preview is off in
// a workspace): `volume:/Volumes/<c>/<s>/<volume>[/dir]`. A volume has no skills API, so `get` is null there.
//
// Only Markdown is ingested. A `scripts/` folder is never read (nothing is executed in 2.0.0) and is listed as ignored;
// reference files are listed (at most 5, 50,000 characters each) but not loaded.
import { createHash } from 'node:crypto'

export const SKILL_BODY_MAX_CHARS = 20000
export const REF_MAX_FILES = 5
export const REF_MAX_CHARS = 50000

export type SourceErrorCode = 'not_found' | 'forbidden' | 'unavailable' | 'bad_frontmatter' | 'too_large' | 'invalid_source' | 'invalid_skill'

/** A failure the admin tab can name. Never carries a token or a response body. */
export class SourceError extends Error {
  code: SourceErrorCode
  constructor(code: SourceErrorCode, message?: string) {
    super(message || code)
    this.name = 'SourceError'
    this.code = code
  }
}

export interface SkillRef {
  name: string
}
export type BundleFile = { path: string; kind: 'reference' | 'ignored'; reason?: 'scripts' | 'too_large' | 'too_many' | 'not_markdown'; size?: number }
export interface Bundle {
  skillMd: string
  files: BundleFile[]
}
export interface SkillMetadata {
  etag: string | null
  description: string | null
  from: 'api'
}

/** The one interface behind UC Skills and the UC Volume fallback. Every call that reads content takes the CALLER's token. */
export interface UcSkillsSource {
  kind: 'uc-skills' | 'volume'
  /** the short name used in `uc:<label>/<skill>` */
  label: string
  list(token: string): Promise<SkillRef[]>
  /** etag + description from the skills API through the app SP; null when it cannot answer (the frontmatter is the fallback) */
  get(token: string, ref: SkillRef): Promise<SkillMetadata | null>
  readBundle(token: string, ref: SkillRef): Promise<Bundle>
}

export interface SourceDeps {
  host: string
  fetchImpl?: typeof fetch
  /** the app service principal's token (skills API metadata only); null/absent = no SP */
  spToken?: () => Promise<string | null>
}

export const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

// ---- SKILL.md ------------------------------------------------------------------------------------------------------

export interface ParsedSkill {
  name: string
  description: string
  disableModelInvocation: boolean
  body: string
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

const unquote = (v: string): string => v.trim().replace(/^(['"])([\s\S]*)\1$/, '$2').trim()

/** Parses SKILL.md. Throws bad_frontmatter without `name` and `description`, too_large when the body passes 20,000 characters. */
export function parseSkillMd(text: string): ParsedSkill {
  const m = FRONTMATTER.exec(String(text || ''))
  if (!m) throw new SourceError('bad_frontmatter', 'SKILL.md must start with YAML frontmatter that sets name and description')
  const fields: Record<string, string> = {}
  for (const line of (m[1] as string).split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i <= 0 || /^\s/.test(line)) continue
    fields[line.slice(0, i).trim().toLowerCase()] = unquote(line.slice(i + 1))
  }
  if (!fields.name || !fields.description) throw new SourceError('bad_frontmatter', 'the frontmatter needs both name and description')
  const body = String(text).slice(m[0].length)
  if (body.length > SKILL_BODY_MAX_CHARS) throw new SourceError('too_large', `the skill body is over ${SKILL_BODY_MAX_CHARS} characters`)
  return {
    name: fields.name,
    description: fields.description,
    disableModelInvocation: /^true$/i.test(fields['disable-model-invocation'] || ''),
    body,
  }
}

// ---- source URIs ---------------------------------------------------------------------------------------------------

export type ParsedSource =
  | { kind: 'uc-skills'; catalog: string; schema: string; label: string; root: string }
  | { kind: 'volume'; label: string; root: string }

const UC_NAME = /^[A-Za-z0-9_-]{1,255}$/
const PATH_SEG = /^[A-Za-z0-9_.-]{1,255}$/
const safeSeg = (s: string): boolean => PATH_SEG.test(s) && s !== '.' && s !== '..'

/** `uc-skills:<catalog>.<schema>` or `volume:/Volumes/<catalog>/<schema>/<volume>[/dir…]`; null for anything else. */
export function parseSourceUri(uri: unknown): ParsedSource | null {
  const s = typeof uri === 'string' ? uri.trim() : ''
  if (s.startsWith('uc-skills:')) {
    const parts = s.slice('uc-skills:'.length).split('.')
    if (parts.length !== 2 || !parts.every((p) => UC_NAME.test(p))) return null
    const [catalog, schema] = parts as [string, string]
    return { kind: 'uc-skills', catalog, schema, label: `${catalog}.${schema}`, root: `/Skills/${catalog}/${schema}` }
  }
  if (s.startsWith('volume:/Volumes/')) {
    const segs = s.slice('volume:/Volumes/'.length).split('/')
    if (segs.length < 3 || !segs.every(safeSeg)) return null
    const [c, sch, vol, ...dir] = segs as [string, string, string, ...string[]]
    return { kind: 'volume', label: `${c}.${sch}.${vol}${dir.length ? `/${dir.join('/')}` : ''}`, root: `/Volumes/${segs.join('/')}` }
  }
  return null
}

// ---- the Files API -------------------------------------------------------------------------------------------------

const enc = (p: string): string => p.split('/').map(encodeURIComponent).join('/')

function codeFor(status: number): SourceErrorCode {
  return status === 404 ? 'not_found' : status === 401 || status === 403 ? 'forbidden' : 'unavailable'
}

interface DirEntry {
  name?: string
  is_directory?: boolean
  file_size?: number
}

async function api(f: typeof fetch, url: string, token: string): Promise<Response> {
  try {
    return await f(url, { headers: { Authorization: `Bearer ${token}` } })
  } catch {
    throw new SourceError('unavailable')
  }
}

async function listDir(f: typeof fetch, host: string, token: string, dir: string): Promise<DirEntry[]> {
  const out: DirEntry[] = []
  let pageToken = ''
  for (let page = 0; page < 50; page++) {
    const qs = pageToken ? `?page_token=${encodeURIComponent(pageToken)}` : ''
    const res = await api(f, `${host}/api/2.0/fs/directories${enc(dir)}${qs}`, token)
    if (!res.ok) throw new SourceError(codeFor(res.status))
    const d = (await res.json().catch(() => ({}))) as { contents?: DirEntry[]; next_page_token?: string }
    out.push(...(d.contents || []))
    pageToken = d.next_page_token || ''
    if (!pageToken) break
  }
  return out
}

async function readFile(f: typeof fetch, host: string, token: string, file: string): Promise<string> {
  const res = await api(f, `${host}/api/2.0/fs/files${enc(file)}`, token)
  if (!res.ok) throw new SourceError(codeFor(res.status))
  return res.text()
}

/** Builds the adapter for a source URI (invalid_source when the URI is not one of the two shapes). */
export function createSkillsSource(uri: string, deps: SourceDeps): UcSkillsSource {
  const src = parseSourceUri(uri)
  if (!src) throw new SourceError('invalid_source')
  const f = deps.fetchImpl || fetch
  const skillDir = (ref: SkillRef): string => {
    if (!safeSeg(ref?.name)) throw new SourceError('invalid_skill')
    return `${src.root}/${ref.name}`
  }
  return {
    kind: src.kind,
    label: src.label,
    async list(token) {
      const entries = await listDir(f, deps.host, token, src.root)
      return entries.filter((e) => e.is_directory && e.name && safeSeg(e.name)).map((e) => ({ name: e.name as string }))
    },
    async get(_token, ref) {
      if (src.kind !== 'uc-skills') return null
      const sp = await (deps.spToken?.() ?? Promise.resolve(null)).catch(() => null)
      if (!sp || !safeSeg(ref?.name)) return null
      try {
        const res = await f(`${deps.host}/api/2.1/unity-catalog/skills/${src.catalog}.${src.schema}.${ref.name}`, { headers: { Authorization: `Bearer ${sp}` } })
        if (!res.ok) return null
        const d = (await res.json()) as { etag?: unknown; description?: unknown }
        return { etag: typeof d.etag === 'string' ? d.etag : null, description: typeof d.description === 'string' ? d.description : null, from: 'api' }
      } catch {
        return null
      }
    },
    async readBundle(token, ref) {
      const dir = skillDir(ref)
      const skillMd = await readFile(f, deps.host, token, `${dir}/SKILL.md`)
      const files: BundleFile[] = []
      let refs = 0
      let entries: DirEntry[] = []
      try {
        entries = await listDir(f, deps.host, token, dir)
      } catch {
        entries = [] // the listing is informational; SKILL.md is what gets pinned
      }
      for (const e of entries) {
        if (!e.name || e.name === 'SKILL.md') continue
        if (e.is_directory) {
          // never descended: a scripts/ folder is not read, any other folder is not ingested in 2.0.0
          files.push({ path: `${e.name}/`, kind: 'ignored', reason: e.name.toLowerCase() === 'scripts' ? 'scripts' : 'not_markdown' })
          continue
        }
        const size = typeof e.file_size === 'number' ? e.file_size : undefined
        if (!/\.md$/i.test(e.name)) files.push({ path: e.name, kind: 'ignored', reason: 'not_markdown', size })
        else if (size !== undefined && size > REF_MAX_CHARS) files.push({ path: e.name, kind: 'ignored', reason: 'too_large', size })
        else if (refs >= REF_MAX_FILES) files.push({ path: e.name, kind: 'ignored', reason: 'too_many', size })
        else {
          refs++
          files.push({ path: e.name, kind: 'reference', size })
        }
      }
      return { skillMd, files }
    },
  }
}

// ---- the admin probe -----------------------------------------------------------------------------------------------

export type ProbeState = 'on' | 'not_found' | 'forbidden' | 'unavailable' | 'no_credentials' | 'not_applicable'

/**
 * One list call of the skills API as the app SP. 200 = the API answers; 404 is AMBIGUOUS (the preview is off in the workspace,
 * or the schema does not exist: UC answers both the same way), so the admin tab must name both. Volumes have no skills API.
 */
export async function probeSkillsApi(uri: string, deps: SourceDeps): Promise<{ state: ProbeState }> {
  const src = parseSourceUri(uri)
  if (!src) throw new SourceError('invalid_source')
  if (src.kind !== 'uc-skills') return { state: 'not_applicable' }
  const sp = await (deps.spToken?.() ?? Promise.resolve(null)).catch(() => null)
  if (!sp) return { state: 'no_credentials' }
  try {
    const res = await (deps.fetchImpl || fetch)(`${deps.host}/api/2.1/unity-catalog/skills?parent=${encodeURIComponent(`schemas/${src.catalog}.${src.schema}`)}&page_size=1`, {
      headers: { Authorization: `Bearer ${sp}` },
    })
    if (res.ok) return { state: 'on' }
    return { state: res.status === 404 ? 'not_found' : res.status === 401 || res.status === 403 ? 'forbidden' : 'unavailable' }
  } catch {
    return { state: 'unavailable' }
  }
}

// ---- the run-time access check --------------------------------------------------------------------------------------

/**
 * One Files API read of a skill's SKILL.md with the CALLER's token: the HTTP status, or 0 when the request failed. UC enforces who
 * may read; the app never uses its own identity for this. The content is not used (the pinned copy is served), so the body is dropped.
 */
export async function readSkillMdStatus(uri: string, ref: SkillRef, token: string, deps: { host: string; fetchImpl?: typeof fetch }): Promise<number> {
  const src = parseSourceUri(uri)
  if (!src || !safeSeg(ref?.name)) return 403
  try {
    const res = await (deps.fetchImpl || fetch)(`${deps.host}/api/2.0/fs/files${enc(`${src.root}/${ref.name}/SKILL.md`)}`, { headers: { Authorization: `Bearer ${token}` } })
    void res.body?.cancel().catch(() => {})
    return res.status
  } catch {
    return 0
  }
}
