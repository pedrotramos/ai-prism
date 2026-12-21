// The SHAPE check of the SQL a Genie answer ran (item 34, D30): is this text exactly ONE `SELECT ...` or `WITH ... SELECT ...` statement?
//
// THIS IS NOT THE SECURITY BOUNDARY. Whether the export can write anything is decided by Databricks: the export statement runs with the caller's
// token exchanged for `sql:restricted-query` (server/domains/genie/genieReadOnlyToken.ts), and the workspace refuses DML, DDL and volume access in that read-only
// session (probe P1, scripts/probe/genie-export-readonly.mjs). A text scanner cannot prove a SELECT has no side effects: `SELECT create_file(...)`
// writes files, and so can any UDF, view, column mask or function Databricks adds later. Three QA rounds found a lexical bypass each time, so there
// is no word list of any kind here, and none is wanted.
//
// What this check is for: the text the export sends is ONE query, the one Genie produced, so a second statement can never ride along and the
// request carries exactly what the answer ran. It is an allowlist that fails closed on anything it does not fully understand:
//
//   1. Line endings are normalised first (CR, CRLF, U+2028, U+2029, U+0085 are all a newline), so no terminator the engine honours can hide
//      behind one the scanner ignores. Any other control character (NUL, VT, FF, ESC, DEL, C1) is refused outright; tab and newline stay.
//   2. ONE tokenizer reads the whole text. Outside a quoted token only ASCII is understood: letters, digits and `_` (words), space, tab, newline,
//      and a short set of operator characters. Anything else (a non-ASCII or non-breaking space, `$`, `#`, `\`, `@`, `{`, `?`) is an unknown form: refused.
//      `$$ ... $$` and `$tag$ ... $tag$` are NOT strings here (the engine does not treat them as such), so they fall under the same rule.
//   3. Comments: `-- ...` to the end of the (normalised) line; `/* ... */` ends at the FIRST `*/`, the earliest end any engine could pick. A
//      block comment that contains another `/*` is ambiguous (nested or not), and an unterminated one is refused.
//   4. Strings ('..' and ".."): a doubled quote stays inside. A backslash directly before the quote is read as an escape by some engines and
//      not by others (and never in a raw string), so an ODD run of backslashes before a quote is refused; an even run reads the same
//      either way. Quoted names (`..`) have no escapes. An unterminated token of any kind is refused.
//   5. Exactly ONE statement: the first word is SELECT or WITH, and a `;` is allowed only as the last token. `;;`, a `;` anywhere else, is refused.
//   6. A WITH list is followed by a SELECT: after `WITH [RECURSIVE] name [(columns)] AS (...) [, name AS (...)]...` the main query must start with
//      SELECT. This is grammar, not a word list: `WITH c AS (SELECT 1) DELETE FROM t` is refused because its main statement is not a query.
//
// A single SELECT with a side effect passes this check on purpose (`SELECT create_file(...)`, `SELECT * INTO ...`, a bare column called `set`):
// the restricted session is what stops it, and the route tests prove the export only ever runs under that token.

// the operator characters understood outside a quoted token (`-` and `/` as comment openers are handled before this); `;` is checked on its own
const OPERATORS = new Set(['(', ')', ',', '.', '*', '+', '-', '/', '%', '=', '<', '>', '!', '&', '|', '^', '~', ':', '[', ']', ';'])

const LINE_BREAKS = /\r\n|[\r\u0085\u2028\u2029]/g
// every control character except tab (U+0009) and newline (U+000A); line breaks other than newline are gone by now
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/
const WORD_CHAR = /[A-Za-z0-9_]/

type Token = { kind: 'word'; text: string } | { kind: 'op'; text: string } | { kind: 'quoted' }

function tokenize(input: string): Token[] | null {
  const s = input.replace(LINE_BREAKS, '\n')
  if (CONTROL.test(s)) return null
  const n = s.length
  const out: Token[] = []
  let i = 0
  while (i < n) {
    const c = s[i]!
    if (c === ' ' || c === '\t' || c === '\n') {
      i++
    } else if (c === '-' && s[i + 1] === '-') {
      const end = s.indexOf('\n', i + 2)
      i = end < 0 ? n : end + 1
    } else if (c === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2)
      if (end < 0) return null // unterminated
      if (s.slice(i + 2, end).includes('/*')) return null // nested or not: ambiguous
      i = end + 2
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1
      let backslashes = 0
      let closed = false
      while (j < n) {
        const d = s[j]!
        if (d === c) {
          if (c !== '`' && backslashes % 2 === 1) return null // an escape for some engines, not for others
          if (s[j + 1] === c) {
            j += 2 // a doubled quote stays inside the token
            backslashes = 0
            continue
          }
          closed = true
          break
        }
        backslashes = d === '\\' && c !== '`' ? backslashes + 1 : 0
        j++
      }
      if (!closed) return null
      out.push({ kind: 'quoted' })
      i = j + 1
    } else if (WORD_CHAR.test(c)) {
      let j = i + 1
      while (j < n && WORD_CHAR.test(s[j]!)) j++
      out.push({ kind: 'word', text: s.slice(i, j).toLowerCase() })
      i = j
    } else if (OPERATORS.has(c)) {
      out.push({ kind: 'op', text: c })
      i++
    } else {
      return null // not understood: `$`, `#`, `\`, `@`, `{`, non-ASCII outside a quote, ...
    }
  }
  return out
}

type Word = { kind: 'word'; text: string }
const isWord = (t: Token | undefined, text: string): t is Word => t?.kind === 'word' && t.text === text
const isOp = (t: Token | undefined, text: string): boolean => t?.kind === 'op' && t.text === text

/** True when the tokens of a WITH statement are `[RECURSIVE] name [(cols)] AS [[NOT] MATERIALIZED] (...) {, name ...} SELECT ...`. */
function withListEndsInSelect(body: Token[]): boolean {
  let i = 1 // body[0] is WITH
  // the index moves past one balanced parenthesised group starting at body[i]; false when there is none or it is not balanced
  const skipGroup = (): boolean => {
    if (!isOp(body[i], '(')) return false
    let depth = 0
    for (; i < body.length; i++) {
      if (isOp(body[i], '(')) depth++
      else if (isOp(body[i], ')') && --depth === 0) {
        i++
        return true
      }
    }
    return false
  }
  if (isWord(body[i], 'recursive')) i++
  for (;;) {
    const name = body[i]
    if (!name || (name.kind !== 'word' && name.kind !== 'quoted')) return false
    i++
    if (isOp(body[i], '(') && !skipGroup()) return false // the column list
    if (!isWord(body[i], 'as')) return false
    i++
    if (isWord(body[i], 'not')) i++
    if (isWord(body[i], 'materialized')) i++
    if (!skipGroup()) return false
    if (isOp(body[i], ',')) {
      i++
      continue
    }
    break
  }
  return isWord(body[i], 'select')
}

/**
 * True only for exactly ONE `SELECT ...` or `WITH ... SELECT ...` statement that this module fully understands. Anything else, and anything
 * ambiguous, is false. NOT a read-only guarantee: see the header; Databricks enforces that through the restricted token.
 */
export function isSingleSelectStatement(sql: unknown): boolean {
  if (typeof sql !== 'string' || !sql.trim()) return false
  const tokens = tokenize(sql)
  if (!tokens) return false
  let end = tokens.length
  const last = tokens[end - 1]
  if (isOp(last, ';')) end-- // the one trailing semicolon
  const body = tokens.slice(0, end)
  if (body.some((t) => isOp(t, ';'))) return false
  const first = body[0]
  if (first?.kind !== 'word') return false
  if (first.text === 'select') return true
  return first.text === 'with' && withListEndsInSelect(body)
}
