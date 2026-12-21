import { execStatement } from '../../../warehouse.ts'
import { ucResolveCacheGet, ucResolveCachePut } from '../../../ucResolveCache.ts'
import type { Json } from './types.ts'

// UC parameter types we know how to bind as SQL statement parameters and
// describe as JSON Schema. Complex types (ARRAY/MAP/STRUCT) are excluded from
// the picker — the Statement Execution API's parameter binding doesn't cover
// them well, and it keeps the tool-call argument shape simple for the model.
function sqlTypeToJsonSchema(fullType: string | null | undefined): Record<string, string> | null {
  const t = (fullType || '').toLowerCase().trim()
  if (/^(string|varchar|char)/.test(t)) return { type: 'string' }
  if (/^(tinyint|smallint|int|integer|bigint|long|byte)/.test(t)) return { type: 'integer' }
  if (/^(float|double|decimal|numeric|real)/.test(t)) return { type: 'number' }
  if (/^boolean/.test(t)) return { type: 'boolean' }
  if (/^(date|timestamp|interval)/.test(t)) return { type: 'string', description: `formato ${t}` }
  return null // unsupported (array/map/struct/binary/void)
}

/** Search Unity Catalog Functions the user can see, by name substring. */
export async function searchUcFunctions(token: string, query: string, limit = 20) {
  const q = (query || '').trim()
  const { rows: routineRows } = await execStatement(
    token,
    `SELECT specific_catalog, specific_schema, specific_name, comment
     FROM system.information_schema.routines
     WHERE routine_type = 'FUNCTION'
       AND specific_catalog NOT IN ('system')
       AND specific_name ILIKE :pattern
     ORDER BY specific_catalog, specific_schema, specific_name
     LIMIT :limit`,
    [
      { name: 'pattern', type: 'STRING', value: `%${q}%` },
      { name: 'limit', type: 'INT', value: String(limit) },
    ]
  )
  if (!routineRows.length) return []

  const results = await Promise.all(routineRows.map((row) => ucFunctionFromRow(token, row as [string | null, string | null, string | null, string | null])))
  return results.filter((r) => r.supported)
}

async function ucFunctionFromRow(token: string, row: [string | null, string | null, string | null, string | null]) {
  const [cat, sch, name, comment] = row
  const { rows: paramRows } = await execStatement(
    token,
    `SELECT parameter_name, full_data_type, comment
     FROM system.information_schema.parameters
     WHERE specific_catalog = :cat AND specific_schema = :sch AND specific_name = :name
       AND parameter_mode = 'IN'
     ORDER BY ordinal_position`,
    [
      { name: 'cat', type: 'STRING', value: cat },
      { name: 'sch', type: 'STRING', value: sch },
      { name: 'name', type: 'STRING', value: name },
    ]
  )
  const params = paramRows.map((prow) => {
    const [pname, ptype, pcomment] = prow as [string | null, string | null, string | null, string | null]
    return { name: pname, type: ptype, comment: pcomment || '', jsonSchema: sqlTypeToJsonSchema(ptype) }
  })
  return {
    kind: 'uc',
    catalog: cat,
    schema: sch,
    name,
    fullName: `${cat}.${sch}.${name}`,
    comment: comment || '',
    params,
    supported: params.every((p) => p.jsonSchema),
  }
}

/**
 * Server-side resolution of ONE client-supplied UC ref (security C-01): the exact function (bound parameters, no pattern) is looked up with the
 * caller's own token, and the ref the turn uses is rebuilt from what the catalog returned. Nothing the client sent (names, params, types, comment)
 * survives; an unknown or unsupported function is null.
 */
export async function resolveUcFunctionRef(token: string, ref: { catalog?: unknown; schema?: unknown; name?: unknown }) {
  if (typeof ref?.catalog !== 'string' || typeof ref.schema !== 'string' || typeof ref.name !== 'string') return null
  if (!ref.catalog || !ref.schema || !ref.name || ref.catalog.toLowerCase() === 'system') return null
  const { rows } = await execStatement(
    token,
    `SELECT specific_catalog, specific_schema, specific_name, comment
     FROM system.information_schema.routines
     WHERE routine_type = 'FUNCTION'
       AND specific_catalog NOT IN ('system')
       AND specific_catalog = :cat AND specific_schema = :sch AND specific_name = :name
     LIMIT 1`,
    [
      { name: 'cat', type: 'STRING', value: ref.catalog },
      { name: 'sch', type: 'STRING', value: ref.schema },
      { name: 'name', type: 'STRING', value: ref.name },
    ]
  )
  if (!rows.length) return null
  const fn = await ucFunctionFromRow(token, rows[0] as [string | null, string | null, string | null, string | null])
  // the catalog is the authority, but the identifiers it returns still go through quoteIdent at call time
  return fn.supported ? fn : null
}

/** resolveUcFunctionRef behind the per-user short-TTL cache (server/ucResolveCache.ts): repeat turns of a session cost no statement. */
export async function resolveUcFunctionRefCached(email: string, token: string, ref: Json) {
  if (typeof ref?.catalog !== 'string' || typeof ref.schema !== 'string' || typeof ref.name !== 'string') return null
  const hit = ucResolveCacheGet(email, ref.catalog, ref.schema, ref.name)
  if (hit) return hit as Awaited<ReturnType<typeof resolveUcFunctionRef>>
  const fn = await resolveUcFunctionRef(token, ref)
  if (fn) ucResolveCachePut(email, ref.catalog, ref.schema, ref.name, fn)
  return fn
}

/** A UC identifier as a backtick-quoted SQL identifier (security C-01): control characters are refused (Unicode Cc incl. C0/C1/DEL, Cf incl. bidi and zero-width, lone surrogates, line/paragraph separators), an embedded backtick is doubled. */
export function quoteIdent(id: unknown): string {
  if (typeof id !== 'string' || !id.length) throw new Error('invalid identifier')
  // eslint-disable-next-line no-control-regex
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(id)) throw new Error('invalid identifier')
  return `\`${id.replace(/`/g, '``')}\``
}

const TOOL_REF_KINDS = new Set(['uc', 'genie', 'genie-one', 'vector-search', 'mcp-external', 'agent'])

export const MAX_UC_REFS = 20

/**
 * The ONE kind of a client-supplied tool ref (security C-02). A ref that names a kind keeps it only when it is a known kind (a forged or unknown
 * one, `python` included, is null); a ref with no kind is a UC function only by its shape; anything else is null. The org policy and the
 * branches of buildToolDefs both use this kind, so they cannot disagree.
 */
export function canonicalRefKind(ref: Json): string | null {
  if (!ref || typeof ref !== 'object') return null
  const k = ref.kind
  if (k === undefined || k === null || k === '') return ref.catalog && ref.schema && ref.name && Array.isArray(ref.params) ? 'uc' : null
  return typeof k === 'string' && TOOL_REF_KINDS.has(k) ? k : null
}

export function coerceArg(value: unknown, sqlType: string | null | undefined): string {
  const t = (sqlType || '').toLowerCase()
  if (/^boolean/.test(t)) return String(value) === 'true' || value === true ? 'true' : 'false'
  return String(value)
}
