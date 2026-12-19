// validateBody(schema): parse req.body with a zod schema before the handler runs. Invalid -> 400
//   { error: 'invalid_body', code: 'invalid_body', issues: [{ path, code }] }
// and NEVER caller-supplied data: no `message`, no `received`, no `input`, and no caller-chosen object key in a path. A zod issue path carries the
// input's own keys for records, catchall and strict-unknown keys, and array indexes; only keys the SCHEMA declares are returned, every other
// segment is `*`, and the path is capped (MAX_DEPTH segments, MAX_SEGMENT chars). Valid -> req.body is the parsed value.
import type { Request, Response, NextFunction, RequestHandler } from 'express'
import type { z } from 'zod'

const MAX_DEPTH = 8
const MAX_SEGMENT = 64

type Node = { _zod?: { def?: Record<string, any> } } | undefined

/** The schema node reached from `node` by one path segment, and whether the segment names a key the schema declares. Unknown shapes give no node. */
function step(node: Node, seg: PropertyKey, depth = 0): { next: Node; known: boolean } {
  const def = node?._zod?.def
  if (!def || depth > 16) return { next: undefined, known: false }
  switch (def.type) {
    case 'object': {
      const shape = def.shape as Record<string, Node> | undefined
      if (typeof seg === 'string' && shape && Object.prototype.hasOwnProperty.call(shape, seg)) return { next: shape[seg], known: true }
      return { next: def.catchall as Node, known: false }
    }
    case 'array':
      return { next: def.element as Node, known: false }
    case 'record':
      return { next: def.valueType as Node, known: false }
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'readonly':
    case 'nonoptional':
    case 'catch':
      return step(def.innerType as Node, seg, depth + 1)
    case 'pipe':
      return step(def.in as Node, seg, depth + 1)
    case 'union': {
      // a path inside a union does not say which branch: keep it only when every branch that has the key agrees it is declared
      for (const o of (def.options as Node[]) ?? []) {
        const r = step(o, seg, depth + 1)
        if (r.known) return r
      }
      return { next: undefined, known: false }
    }
    default:
      return { next: undefined, known: false }
  }
}

/** A dotted path that is safe to send back: declared keys only, `*` for anything the caller chose. */
export function safePath(schema: unknown, path: readonly PropertyKey[]): string {
  let node = schema as Node
  const out: string[] = []
  for (const seg of path.slice(0, MAX_DEPTH)) {
    const r = step(node, seg)
    node = r.next
    out.push(r.known && typeof seg === 'string' ? seg.slice(0, MAX_SEGMENT) : '*')
  }
  return out.join('.')
}

export function validateBody<T>(schema: z.ZodType<T>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const r = schema.safeParse(req.body)
    if (r.success) {
      req.body = r.data
      next()
      return
    }
    res.status(400).json({
      error: 'invalid_body',
      code: 'invalid_body',
      issues: r.error.issues.map((i) => ({ path: safePath(schema, i.path), code: i.code })),
    })
  }
}
