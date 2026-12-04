// The error answers of the versions API (design-versioning.md §4.7), in pt, en and es.
//
// One body shape for every refusal: { error, code, message } and, where it applies, { phase, retryAfterMs } (a busy lease) or { revision } (a stale base).
// The body NEVER carries content: no title, no slide, no cell, no markdown, no lease token. "Missing" and "not yours" are one answer, so an id never
// confirms that an artifact exists. The language is the caller's `Accept-Language` (the first of pt, en or es by quality); anything else is pt.
import { busyBody } from './artifactBusy.ts'
import type { BusyInfo, BusyLang } from './artifactBusy.ts'
import type { VersionedKind } from '../../shared/artifactVersions.ts'

const LANGS: readonly BusyLang[] = ['pt', 'en', 'es']

/** The language a request asks for: the highest-quality tag of `Accept-Language` whose primary subtag is pt, en or es; pt when none is. */
export function langOfRequest(req: { get?: (name: string) => string | undefined }): BusyLang {
  const raw = String(req.get?.('accept-language') ?? '')
  const tags = raw
    .split(',')
    .map((part, i) => {
      const [tag = '', ...params] = part.trim().split(';')
      const q = params.map((p) => /^\s*q\s*=\s*([\d.]+)\s*$/i.exec(p)?.[1]).find((v) => v != null)
      return { primary: tag.trim().toLowerCase().split('-')[0] ?? '', q: q != null && Number.isFinite(Number(q)) ? Number(q) : 1, i }
    })
    .filter((t) => t.primary && t.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i)
  for (const t of tags) if ((LANGS as readonly string[]).includes(t.primary)) return t.primary as BusyLang
  return 'pt'
}

type Words = Record<BusyLang, string>
const KIND_WORD: Record<VersionedKind, Words> = {
  deck: { pt: 'este deck', en: 'this deck', es: 'este deck' },
  spreadsheet: { pt: 'esta planilha', en: 'this spreadsheet', es: 'esta hoja de cálculo' },
  document: { pt: 'este documento', en: 'this document', es: 'este documento' },
}

const MESSAGES = {
  artifact_not_found: { pt: 'artefato não encontrado', en: 'artifact not found', es: 'artefacto no encontrado' },
  version_not_found: { pt: 'versão não encontrada', en: 'version not found', es: 'versión no encontrada' },
  artifact_read_only: {
    pt: 'você pode ver este artefato, mas só quem pode editá-lo cria ou restaura versões',
    en: 'you can view this artifact, but only someone who can edit it creates or restores versions',
    es: 'puedes ver este artefacto, pero solo quien puede editarlo crea o restaura versiones',
  },
  revision_required: {
    pt: 'envie a revisão em que a ação se baseia (cabeçalho If-Match)',
    en: 'send the revision the action is based on (If-Match header)',
    es: 'envía la revisión en la que se basa la acción (encabezado If-Match)',
  },
  revision_invalid: { pt: 'revisão base inválida', en: 'invalid base revision', es: 'revisión base inválida' },
  invalid_kind: { pt: 'tipo de artefato inválido', en: 'invalid artifact kind', es: 'tipo de artefacto inválido' },
  invalid_id: { pt: 'identificador inválido', en: 'invalid identifier', es: 'identificador inválido' },
  invalid_version: { pt: 'número de versão inválido', en: 'invalid version number', es: 'número de versión inválido' },
  invalid_cursor: { pt: 'cursor inválido', en: 'invalid cursor', es: 'cursor inválido' },
  invalid_format: { pt: 'formato de exportação inválido', en: 'invalid export format', es: 'formato de exportación inválido' },
  export_unsupported: {
    pt: 'este tipo não exporta por GET: envie as operações de pintura do cliente por POST',
    en: 'this kind does not export by GET: POST the paint operations the client extracted',
    es: 'este tipo no se exporta por GET: envía por POST las operaciones de pintura del cliente',
  },
  export_slides_mismatch: {
    pt: 'o número de slides enviados não é o da versão: exporte os slides desta versão, não os de outra',
    en: 'the number of slides sent is not the version\'s: export the slides of this version, not another one\'s',
    es: 'el número de diapositivas enviadas no es el de la versión: exporta las diapositivas de esta versión, no las de otra',
  },
  no_slides: { pt: 'sem slides para exportar', en: 'no slides to export', es: 'sin diapositivas para exportar' },
  internal_error: { pt: 'erro interno', en: 'internal error', es: 'error interno' },
} satisfies Record<string, Words>
export type VersionErrorCode = keyof typeof MESSAGES

interface ResLike {
  status(code: number): { json(body: unknown): unknown }
}
interface ReqLike {
  get?: (name: string) => string | undefined
}

/** Sends `status` with { error, code, message } (and `extra`, which is never content). Returns the response so a route can `return sendVersionError(...)`. */
export function sendVersionError(req: ReqLike, res: ResLike, status: number, code: VersionErrorCode, extra: Record<string, unknown> = {}) {
  const lang = langOfRequest(req)
  return res.status(status).json({ error: code, code, message: MESSAGES[code][lang], ...extra })
}

/** 409 <kind>_busy {phase, retryAfterMs}: the same body the save routes send (busyBody), in the caller's language. */
export function sendVersionBusy(req: ReqLike, res: ResLike, kind: VersionedKind, info?: Partial<BusyInfo> | null) {
  return res.status(409).json(busyBody(kind, info, langOfRequest(req)))
}

/** 409 <kind>_conflict: the If-Match revision is not the artifact's. Carries the current REVISION only, never the artifact. */
export function sendVersionConflict(req: ReqLike, res: ResLike, kind: VersionedKind, revision: number | undefined) {
  const lang = langOfRequest(req)
  const word = KIND_WORD[kind][lang]
  const message =
    lang === 'en' ? `${word} was changed in another tab or session; reload it and try again`
    : lang === 'es' ? `${word} fue modificado en otra pestaña o sesión; recárgalo e inténtalo de nuevo`
    : `${word} foi alterado em outra aba ou por outra sessão; recarregue e tente de novo`
  return res.status(409).json({ error: `${kind}_conflict`, code: `${kind}_conflict`, message, ...(revision != null ? { revision } : {}) })
}

/** 400 <kind>_revision_invalid: If-Match is present but not a positive integer. */
export function sendVersionRevisionInvalid(req: ReqLike, res: ResLike, kind: VersionedKind) {
  const lang = langOfRequest(req)
  return res.status(400).json({ error: `${kind}_revision_invalid`, code: `${kind}_revision_invalid`, message: MESSAGES.revision_invalid[lang] })
}
