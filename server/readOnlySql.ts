// The read-only gate for the SQL a Genie answer ran (item 34): may this text be sent to Statement Execution as the user's export?
//
// The SQL came from an LLM and runs with the CALLER's own token, so Unity Catalog still decides what she may touch; this gate is the second
// lock. It is an ALLOWLIST that fails closed, not a list of bad patterns: it accepts only what it fully understands, and refuses at the first
// thing it does not. Its rule for every doubt is the same: when the gate and the SQL engine could read a character differently, refuse.
//
//   1. Line endings are normalised first (CR, CRLF, U+2028, U+2029, U+0085 are all a newline), so no terminator the engine honours can hide
//      behind one the scanner ignores. Any other control character (NUL, VT, FF, ESC, DEL, C1) is refused outright; tab and newline stay.
//   2. ONE tokenizer reads the whole text. Outside a quoted token only ASCII is understood: letters, digits and `_` (words), space, tab, newline,
//      and a short set of operator characters. Anything else (a non-ASCII or non-breaking space, `$`, `#`, `\`, `@`, `{`, `?`) is an unknown form: refused.
//      `$$ ... $$` and `$tag$ ... $tag$` are NOT strings here: the engine does not treat them as such, so a body inside them would be code. They
//      fall under the same rule (`$` is refused), which is why a comment opener hidden in one cannot hide anything.
//   3. Comments: `-- ...` to the end of the (normalised) line; `/* ... */` ends at the FIRST `*/`, the earliest end any engine could pick. A
//      block comment that contains another `/*` is ambiguous (nested or not), and an unterminated one is refused.
//   4. Strings ('..' and ".."): a doubled quote stays inside. A backslash directly before the quote is read as an escape by some engines and
//      not by others (and never in a raw string), so an ODD run of backslashes before a quote is refused; an even run reads the same
//      either way. Quoted names (`..`) have no escapes. An unterminated token of any kind is refused.
//   5. Exactly ONE statement: the first word is SELECT or WITH, and a `;` is allowed only as the last token. `;;`, a `;` anywhere else, is refused.
//   6. No write, DDL or utility word anywhere as a bare word, and no `INTO` (so no SELECT ... INTO, no INSERT INTO, no COPY INTO). A CTE can end
//      in INSERT/UPDATE/DELETE/MERGE; a keyword in a string, a quoted name, a comment or inside a longer word is not a bare word.
//
// A column literally named like one of those words must be backticked (as Genie writes it); the price of failing closed is that a bare one is refused.

// every word that starts or makes a statement that writes, changes a schema, a grant or the session, or runs code
const DENIED_WORDS = new Set([
  'insert', 'update', 'delete', 'merge', 'upsert', 'drop', 'create', 'alter', 'truncate', 'grant', 'revoke', 'deny', 'copy', 'call', 'execute', 'exec',
  'use', 'set', 'reset', 'unset', 'optimize', 'vacuum', 'refresh', 'repair', 'msck', 'restore', 'undrop', 'into', 'overwrite', 'rename', 'declare', 'begin',
  'reflect', 'try_reflect', 'java_method',
])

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

/** True only for exactly ONE read statement that this module fully understands. Anything else, and anything ambiguous, is false. */
export function isReadOnlySql(sql: unknown): boolean {
  if (typeof sql !== 'string' || !sql.trim()) return false
  const tokens = tokenize(sql)
  if (!tokens) return false
  let end = tokens.length
  const last = tokens[end - 1]
  if (last?.kind === 'op' && last.text === ';') end-- // the one trailing semicolon
  const body = tokens.slice(0, end)
  const first = body[0]
  if (!first || first.kind !== 'word' || (first.text !== 'select' && first.text !== 'with')) return false
  for (const t of body) {
    if (t.kind === 'op' && t.text === ';') return false
    if (t.kind === 'word' && DENIED_WORDS.has(t.text)) return false
  }
  return true
}
