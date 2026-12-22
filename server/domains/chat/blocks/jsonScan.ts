import { type Json } from './types.ts'

// From `text` starting at `start` (which must be at/near the JSON), find the
// first `{` and return { json, end } where `json` is the balanced object string
// and `end` is the index just past its closing `}`. Brace counting respects
// string literals and escapes so braces inside strings don't miscount. Returns
// null if no balanced object is found (truncated / malformed).
export function scanJsonObject(text: Json, start: Json) {
  let i = start
  while (i < text.length && text[i] !== '{') {
    // only whitespace may precede the object; anything else means no block here
    if (!/\s/.test(text[i])) return null
    i++
  }
  if (i >= text.length) return null
  const objStart = i
  let depth = 0
  let inStr = false
  let escaped = false
  const open: string[] = [] // the closers still owed, innermost last (for the end-of-fence recovery below)
  for (; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') {
      depth++
      open.push('}')
    } else if (ch === '[') open.push(']')
    else if (ch === ']') open.pop()
    else if (ch === '}') {
      depth--
      open.pop()
      if (depth === 0) return { json: text.slice(objStart, i + 1), end: i + 1 }
    } else if (ch === '`' && text.startsWith('```', i)) {
      // the fence closes while the object is still open (a model slip: the last closers are missing). Only that is repaired: the closers owed are added
      // and the result must parse; a truncated value, an open string or a stray closer fails the parse and drops the block as ever. The block ends at the fence.
      const body = text.slice(objStart, i).trimEnd() + open.slice().reverse().join('')
      try {
        JSON.parse(body)
        return { json: body, end: i }
      } catch {
        return null
      }
    }
  }
  return null // never balanced — truncated mid-generation
}
