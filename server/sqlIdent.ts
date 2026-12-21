// A small SQL identifier tokenizer shared by the Genie provenance code (server/domains/chat/citations.ts, server/domains/genie/genieProvenance.ts).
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

/**
 * Comments and string literals blanked, LENGTH-PRESERVING (every character becomes a space, newlines stay), so an index in the
 * result is an index in the input. Backtick identifiers are kept whole (with `` escapes). An unterminated comment, string or
 * backtick blanks to the end of input: nothing after it is SQL we can trust.
 */
export function blankSqlNoise(sql: string): string {
  const blank = (from: number, to: number) => sql.slice(from, to).replace(/[^\n]/g, ' ')
  let out = ''
  for (let i = 0; i < sql.length; ) {
    const c = sql[i]!
    const two = sql.slice(i, i + 2)
    let stop = i + 1
    if (two === '--') {
      const e = sql.indexOf('\n', i)
      stop = e === -1 ? sql.length : e
      out += blank(i, stop)
    } else if (two === '/*') {
      // block comments nest (Databricks SQL): blank until the depth is back to 0; unterminated blanks to the end
      let depth = 1
      let j = i + 2
      while (j < sql.length && depth > 0) {
        const pair = sql.slice(j, j + 2)
        if (pair === '/*') {
          depth++
          j += 2
        } else if (pair === '*/') {
          depth--
          j += 2
        } else j++
      }
      stop = depth === 0 ? j : sql.length
      out += blank(i, stop)
    } else if (c === "'" || c === '"') {
      let j = i + 1
      let closed = false
      while (j < sql.length) {
        if (sql[j] === '\\') j += 2
        else if (sql[j] === c) {
          if (sql[j + 1] === c) j += 2
          else {
            closed = true
            break
          }
        } else j++
      }
      stop = closed ? j + 1 : sql.length
      out += blank(i, stop)
    } else if (c === '`') {
      const q = readQuoted(sql, i)
      stop = q ? q.end : sql.length
      out += q ? sql.slice(i, stop) : blank(i, stop)
    } else {
      out += c
    }
    i = stop
  }
  return out
}

/** The same text with the CONTENT of every backtick identifier replaced by underscores (same length): what is left is SQL structure, so a keyword search over it can never match inside an identifier. */
export function maskQuoted(noise: string): string {
  let out = ''
  for (let i = 0; i < noise.length; ) {
    if (noise[i] === '`') {
      const q = readQuoted(noise, i)
      const stop = q ? q.end : noise.length
      out += '`' + '_'.repeat(Math.max(0, stop - i - 2)) + '`'
      i = stop
    } else out += noise[i++]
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
