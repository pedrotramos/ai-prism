// A small SQL identifier tokenizer shared by the Genie provenance code (server/citations.ts, server/genieProvenance.ts).
// It keeps PART BOUNDARIES: a backtick-quoted part is ONE identifier even when it holds dots or spaces, and `` inside
// backticks is an escaped backtick. A name is a list of parts, never a string split on dots, so the rules (exactly three
// parts, no trailing dot, no fourth part) follow from the tokens, not from special cases.

export interface SqlName {
  parts: string[]
  /** index just after the last token that was read */
  end: number
  /** a dangling dot, a part that is not an identifier, or an unterminated backtick: the name must not be used */
  malformed: boolean
}

/** Unquoted parts: word characters and $. The FIRST part of a name must not start with a digit. */
const WORD = /[\w$]/
const SPACE = /\s/

// comments and string literals replaced by a space / empty literal; backticked identifiers kept whole (with `` escapes)
export function blankSqlNoise(sql: string): string {
  let out = ''
  for (let i = 0; i < sql.length; ) {
    const c = sql[i]!
    const two = sql.slice(i, i + 2)
    if (two === '--') {
      const e = sql.indexOf('\n', i)
      i = e === -1 ? sql.length : e
      out += ' '
    } else if (two === '/*') {
      const e = sql.indexOf('*/', i + 2)
      i = e === -1 ? sql.length : e + 2
      out += ' '
    } else if (c === "'" || c === '"') {
      let j = i + 1
      while (j < sql.length) {
        if (sql[j] === '\\') j += 2
        else if (sql[j] === c) {
          if (sql[j + 1] === c) j += 2
          else break
        } else j++
      }
      i = j + 1
      out += "''"
    } else if (c === '`') {
      const q = readQuoted(sql, i)
      const stop = q ? q.end : sql.length
      out += sql.slice(i, stop)
      i = stop
    } else {
      out += c
      i++
    }
  }
  return out
}

/** A backtick-quoted identifier at `at`: the text between the quotes with `` unescaped, or null when it never closes. */
function readQuoted(s: string, at: number): { text: string; end: number } | null {
  let text = ''
  for (let i = at + 1; i < s.length; i++) {
    if (s[i] === '`') {
      if (s[i + 1] === '`') {
        text += '`'
        i++
      } else return { text, end: i + 1 }
    } else text += s[i]
  }
  return null
}

const skipSpace = (s: string, i: number): number => {
  while (i < s.length && SPACE.test(s[i]!)) i++
  return i
}

/**
 * Reads a dotted name at `at` (no leading whitespace is skipped): parts joined by dots with optional whitespace around them.
 * Stops at anything else. Returns null when no identifier starts there; `malformed` when a dot is not followed by a part.
 */
export function readSqlName(s: string, at: number): SqlName | null {
  const parts: string[] = []
  let i = at
  let end = at
  for (;;) {
    let text: string
    if (s[i] === '`') {
      const q = readQuoted(s, i)
      if (!q) return { parts, end: s.length, malformed: true }
      text = q.text
      i = q.end
    } else {
      let j = i
      while (j < s.length && WORD.test(s[j]!)) j++
      if (j === i) return parts.length ? { parts, end, malformed: true } : null // a dot with nothing after it, or no name here
      if (!parts.length && /\d/.test(s[i]!)) return null // a number, not a name
      text = s.slice(i, j)
      i = j
    }
    parts.push(text)
    end = i
    const k = skipSpace(s, i)
    if (s[k] !== '.') return { parts, end, malformed: false }
    // a dot: the next token must be a part, else the name is malformed (a.b.c. / a.b.c.-y)
    i = skipSpace(s, k + 1)
    if (i >= s.length || !(s[i] === '`' || WORD.test(s[i]!))) return { parts, end: k + 1, malformed: true }
    end = k + 1
  }
}

/** A part that needs no quoting to be written back unambiguously. */
export const PLAIN_PART = /^[A-Za-z_][\w$]*$/
export const quotePart = (p: string): string => (PLAIN_PART.test(p) ? p : `\`${p.replace(/`/g, '``')}\``)
